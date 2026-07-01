import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import * as THREE from 'three';
import CrazyGLWrapper, { useContent, useHeroAnimationFrame, useHeroAssetGate, useHeroReady, } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* =====================================================================
   App Screenshot Fan Stack
   ---------------------------------------------------------------------
   Concept: a soft fan of screenshot cards. One card is at the centre-
   front (LEAD), the rest fan out behind it on both sides in a slight
   arc. On each cycle, the lead card lifts up, arcs off to one side, and
   settles back into the deepest slot of the fan — like dealing a card
   off the top of a deck. The card next to the lead slides forward to
   become the new lead, and the rest shift one slot toward the front.

   Animation model — spring physics per card, single-curve lead path.
   Each card carries a critically-damped spring state (position, rotation,
   scale, opacity). Every frame:
     1. We compute the card's TARGET pose from its current slot.
     2. The leaving card's target follows a single cubic Bezier curve in
        3D space (P0 = lead, P3 = back, with two control points lifting it
        high and biased toward the back). RotZ uses a bell-shaped lean and
        scale eases smoothly — all channels are C1-continuous, no phase
        boundaries, no velocity discontinuities.
     3. The spring integrator advances the actual pose toward the target
        with omega = 2π / transitionDuration, zeta ≈ 0.85 (slightly
        underdamped for a touch of overshoot energy).
     4. Per-card stagger: deeper slots receive their new target slightly
        later, producing a wavelike ripple through the fan.

   No linear lerps, no step jumps. Lead card tilts as it lifts and untilts
   as it lands. The Y peak of the Bezier (above the fan's upper extent)
   guarantees the leaving card never clips while Z traverses the deck.

   Coordinate spaces (Three.js world units):
     world  — main scene space. Camera at z ≈ 5.6, looking at origin.
              Cards live around the origin.
     local  — per-card space; card geometry is a 1×aspectHW rectangle
              centred on (0,0).

   Anti-patterns avoided:
   - No `scene.background = equirect`; HDRI used only as `scene.environment`.
   - PMREM-gated first paint: don't render until envLoaded or 1.5s elapse.
   - Allocate once: shadow/glow textures, geometries, materials all in refs.
   - Per-frame allocation kept to zero.
   ===================================================================== */
const MAX_CARDS = 7;
const MIN_CARDS = 3;
const DEFAULT_ASPECT_WH = 1.78; // 16:9 ratio (W/H); converted to H/W when sized.
const SLOT_Z_GAP = 0.04; // world-units gap between adjacent fan slots (z)
/* --- Procedural studio HDRI (equirect, 1024x512) ----------------------
   Vertical sky→floor gradient + discrete radial softboxes. NO horizontal
   continuous structure (would stretch around the equator on reflections). */
function makeStudioEnv(keyHex, fillHex) {
    const W = 1024;
    const H = 512;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    const sky = ctx.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0.0, '#fff4e2');
    sky.addColorStop(0.5, '#f0e0d8');
    sky.addColorStop(0.85, '#5a4854');
    sky.addColorStop(1.0, '#1d1820');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, H);
    const boxes = [
        { x: W * 0.22, y: H * 0.20, r: 220, core: '#ffffff', halo: keyHex },
        { x: W * 0.78, y: H * 0.28, r: 200, core: '#ffffff', halo: fillHex },
        { x: W * 0.48, y: H * 0.10, r: 90, core: '#ffffff', halo: '#ffffff' },
        { x: W * 0.12, y: H * 0.36, r: 60, core: '#ffffff', halo: '#ffffff' },
        { x: W * 0.65, y: H * 0.34, r: 60, core: '#ffffff', halo: '#ffffff' },
    ];
    ctx.globalCompositeOperation = 'lighter';
    for (const b of boxes) {
        const g = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, b.r);
        g.addColorStop(0.0, b.core);
        g.addColorStop(0.4, b.halo);
        const fade = b.halo.length === 9 ? b.halo.slice(0, 7) + '00' : b.halo + '00';
        g.addColorStop(1.0, fade);
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, W, H);
    }
    ctx.globalCompositeOperation = 'source-over';
    return cv;
}
/* Soft drop-shadow canvas. Ambient-occlusion-style soft smear with a
   gentle (NOT dark) center and a very long, smooth falloff that reaches
   zero well before the canvas edge — so the square plane geometry never
   shows through, and the shadow reads as a diffuse ground-projected pool
   rather than a hard blob. Slight vertical compression (Y axis sampled at
   0.6× X) yields a ground-projected elliptical shape: the canvas height
   is shorter relative to width, and the gradient remains circular in
   canvas pixels but is squished by the plane's later non-uniform scale. */
function makeCardShadow() {
    const W = 512;
    const H = 512;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    const cx = W / 2;
    const cy = H / 2;
    // Radius spans 50% of the texture — alpha decays to ZERO at 90% of that
    // radius (i.e. 45% of texture width), so the canvas corners and edges
    // are fully transparent. No square boundary can leak through.
    const R = (Math.min(W, H) / 2) * 0.95;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
    // Soft peak (0.30, not 1.0) — center is ambient occlusion smear, not
    // a dark spot. Long, smooth, near-linear falloff out to 0 well before
    // the texture edge.
    g.addColorStop(0.00, 'rgba(0,0,0,0.30)');
    g.addColorStop(0.20, 'rgba(0,0,0,0.24)');
    g.addColorStop(0.40, 'rgba(0,0,0,0.16)');
    g.addColorStop(0.60, 'rgba(0,0,0,0.08)');
    g.addColorStop(0.80, 'rgba(0,0,0,0.02)');
    g.addColorStop(0.90, 'rgba(0,0,0,0.0)');
    g.addColorStop(1.00, 'rgba(0,0,0,0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    return cv;
}
/* Rounded-rect card geometry. Width = 1, Height = aspectHW (H/W ratio),
   so the caller scales by cardScale to get world dimensions cardScale ×
   cardScale*aspectHW. UVs span [0..1] across the rectangle. */
function buildRoundedRect(aspectHW, cornerRadius, segments = 12) {
    const w = 1;
    const h = aspectHW;
    const halfW = w / 2;
    const halfH = h / 2;
    const shortSide = Math.min(w, h);
    const r = Math.max(0.0001, Math.min(cornerRadius * shortSide, shortSide * 0.49));
    const shape = new THREE.Shape();
    shape.moveTo(-halfW + r, -halfH);
    shape.lineTo(halfW - r, -halfH);
    shape.absarc(halfW - r, -halfH + r, r, -Math.PI / 2, 0, false);
    shape.lineTo(halfW, halfH - r);
    shape.absarc(halfW - r, halfH - r, r, 0, Math.PI / 2, false);
    shape.lineTo(-halfW + r, halfH);
    shape.absarc(-halfW + r, halfH - r, r, Math.PI / 2, Math.PI, false);
    shape.lineTo(-halfW, -halfH + r);
    shape.absarc(-halfW + r, -halfH + r, r, Math.PI, 1.5 * Math.PI, false);
    const geom = new THREE.ShapeGeometry(shape, segments);
    const pos = geom.attributes.position;
    const uvs = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        const y = pos.getY(i);
        uvs[i * 2] = (x + halfW) / w;
        uvs[i * 2 + 1] = (y + halfH) / h;
    }
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geom.computeVertexNormals();
    return geom;
}
/* Smoothstep on [0,1] — used to shape phase blends in the lead-card arc. */
function smoothstep01(t) {
    if (t <= 0)
        return 0;
    if (t >= 1)
        return 1;
    return t * t * (3 - 2 * t);
}
/* Eased cubic on [0,1] — used to reparametrize global animation progress
   so the cubic Bezier parameter itself moves with eased velocity (slow
   start, fastest at the middle, slow finish). */
function easeInOutCubic(t) {
    if (t <= 0)
        return 0;
    if (t >= 1)
        return 1;
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}
function clamp01(t) {
    return t <= 0 ? 0 : t >= 1 ? 1 : t;
}
/* Rest pose for slot `s` in a fan of `total` slots (s=0 lead, s=total-1
   backmost). Cards behind the lead alternate left/right: slot 1 to the
   right, slot 2 to the left, slot 3 further right, etc. The pose is in
   cards-group-local space. */
function computeSlotPose(slot, total, fan) {
    if (slot === 0) {
        // Lead: forward, centred, slightly larger.
        return {
            x: 0,
            y: 0,
            z: 0,
            rotZ: 0,
            scale: 1.05,
            opacity: 1,
        };
    }
    const rank = slot; // 1..total-1
    const side = rank % 2 === 1 ? 1 : -1;
    const tier = Math.ceil(rank / 2); // 1,1,2,2,3,3,...
    const SPACING = 0.30;
    const theta = side * tier * SPACING * (0.32 + 0.78 * fan);
    const arcR = 1.35;
    const ax = Math.sin(theta) * arcR * (0.58 + 0.42 * fan);
    // Drop the arc cards slightly so the lead reads as elevated.
    const ay = -0.04 - (1.0 - Math.cos(theta)) * arcR * 0.32;
    // Strictly monotonic z so cards can never intersect.
    const az = -slot * SLOT_Z_GAP;
    const rotZ = -theta * 0.55;
    const scale = 0.93 - 0.045 * (tier - 1);
    return { x: ax, y: ay, z: az, rotZ, scale, opacity: 1 };
}
/* Lead card's target pose during a transition.

   SINGLE smooth path: a cubic Bezier curve through 3D space drives position
   (x, y, z), and matching smooth eases drive rotZ and scale. All channels
   are C1-continuous — no phase boundaries, no velocity discontinuities.

     B(t) = (1-t)³·P0 + 3·(1-t)²·t·P1 + 3·(1-t)·t²·P2 + t³·P3

     P0 = lead.position
     P1 = lead.position + (0, 1.8, -0.05)    — initial velocity points up,
                                                 slightly back
     P2 = back.position + (0, 1.8, -0.5)     — high and well behind back
     P3 = back.position

   At t=0.5 the curve sits at roughly Y = lead.y + 1.75 (peak), Z midway
   between lead.z and back.z, well above the fan's upper envelope —
   guaranteeing no clipping.

   The caller passes `t` already mapped through easeInOutCubic(T) so that
   the bezier parameter moves with eased velocity: slow start, fastest at
   the middle, smooth deceleration into the back slot.

   rotZ: bell-shaped lean — `apexRotZ · 4·t·(1-t)` peaks at t=0.5 and
   smoothly returns to 0; layered on top of a lerp from lead.rotZ to
   back.rotZ so endpoints match exactly with zero velocity at the seams.

   scale: smoothstep ease from lead.scale to back.scale, with a tiny
   positive bump at t=0.5 to suggest the card moving forward toward camera
   while above the fan.

   `side` selects which way the bell-shaped rotZ leans (±) so successive
   throws alternate visually.
*/
function computeLeadTransitionPose(t, total, fan, side) {
    const leadRest = computeSlotPose(0, total, fan);
    const backRest = computeSlotPose(total - 1, total, fan);
    const tt = clamp01(t);
    const omt = 1 - tt;
    const b0 = omt * omt * omt;
    const b1 = 3 * omt * omt * tt;
    const b2 = 3 * omt * tt * tt;
    const b3 = tt * tt * tt;
    // Control points: P1 lifts above lead with slight backward Z bias;
    // P2 sits above the back slot with a stronger backward Z bias so the
    // curve sweeps over the deck before descending into the back.
    //
    // Apex height of the lead→back arc. At t=0.5 the bezier peak Y is
    // approximately 0.75·LIFT_Y above the lead/back y. We need the peak
    // to clear the topmost extent of every fan card (slot.y + cardH/2)
    // by a comfortable margin so the leaving card cannot clip anything at
    // any fanAmount or cardCount setting. The fan's highest rest pose y
    // is 0 (lead); with cardScale 1.4 and aspectHW ~0.56, cardH/2 ≈ 0.39
    // in card-local pose space — so we need peakY ≫ 0.39 + 1.5 ≈ 1.9.
    // LIFT_Y = 3.0 → peakY ≈ 2.25 (margin ≈ 1.86, comfortable).
    const LIFT_Y = 3.0;
    const P1_DZ = -0.05;
    const P2_DZ = -0.5;
    const p0x = leadRest.x, p0y = leadRest.y, p0z = leadRest.z;
    const p1x = leadRest.x, p1y = leadRest.y + LIFT_Y, p1z = leadRest.z + P1_DZ;
    const p2x = backRest.x, p2y = backRest.y + LIFT_Y, p2z = backRest.z + P2_DZ;
    const p3x = backRest.x, p3y = backRest.y, p3z = backRest.z;
    const x = b0 * p0x + b1 * p1x + b2 * p2x + b3 * p3x;
    const y = b0 * p0y + b1 * p1y + b2 * p2y + b3 * p3y;
    // rotZ: bell-shaped lean peaking at t=0.5, layered on top of a smooth
    // endpoint blend. Bell = 4·t·(1-t) ∈ [0,1] with zero slope at 0 and 1.
    const bell = 4 * tt * omt;
    // Delay depth movement until the end of the throw. The front card
    // stays in front while the rest of the stack shifts away, then drops
    // into the back slot in the final third. This prevents the outgoing
    // card from visibly slicing through the cards behind it.
    const zDrop = smoothstep01((tt - 0.68) / 0.32);
    const z = p0z + 0.16 * bell + (p3z - p0z) * zDrop;
    const apexRotZ = -side * 0.44;
    const rotZBase = leadRest.rotZ * omt + backRest.rotZ * tt;
    const rotZ = rotZBase + apexRotZ * bell;
    // Scale: smoothstep ease + tiny bell peak.
    const sEase = smoothstep01(tt);
    const scaleBase = leadRest.scale + (backRest.scale - leadRest.scale) * sEase;
    const scale = scaleBase + 0.03 * bell;
    return { x, y, z, rotZ, scale, opacity: 1 };
}
function FanStackStage(props) {
    const { rootRef, size, input, reducedMotion, screenshots, cardCount, cardScale, cardCornerRadius, fanAmount, cycleInterval, transitionDuration, pointerParallax, ambientFloat, keyColor, fillColor, screenBrightness, shadowStrength, transparentBackground, groupOffsetX, groupOffsetY, } = props;
    // Gate hero readiness on the off-DOM screenshot GL textures (loaded via
    // THREE.TextureLoader, which the DOM cannot see). Flip the single gate true
    // once every requested screenshot has settled (success OR error).
    const [assetReady, setAssetReady] = React.useState(false);
    useHeroAssetGate(assetReady);
    const canvasRef = React.useRef(null);
    const rendererRef = React.useRef(null);
    const sceneRef = React.useRef(null);
    const cameraRef = React.useRef(null);
    const cardsGroupRef = React.useRef(null);
    const cardsRef = React.useRef([]);
    const shadowTexRef = React.useRef(null);
    const fanShadowRef = React.useRef(null);
    const fanShadowMatRef = React.useRef(null);
    const envRTRef = React.useRef(null);
    const pmremRef = React.useRef(null);
    const keyLightRef = React.useRef(null);
    const fillLightRef = React.useRef(null);
    const screenTexturesRef = React.useRef([]);
    const screenAspectsRef = React.useRef([]);
    const yawRef = React.useRef(0);
    const pitchRef = React.useRef(0);
    const envLoadedRef = React.useRef(false);
    const startMsRef = React.useRef(0);
    const elapsedRef = React.useRef(0);
    /* --- Loop state machine ------------------------------------------
       `leadIndex` = which card in cardsRef is currently slot 0 (lead).
       Card at index i has slot `(i - leadIndex + N) % N`.
       - Steady state: cycleTimer counts up to cycleInterval, no animation.
       - At cycleInterval, kick off a transition:
           prevLeadIndex = leadIndex
           leadIndex     = (leadIndex + 1) % N
           transitionT runs 0..1 over `transitionDuration` seconds
           arcSide flips so successive lead cards throw alternately
             left and right for visual variety.
       - Each card has its own spring (per-channel) and chases its target
         pose. Springs are integrated with semi-implicit Euler.
    -------------------------------------------------------------------*/
    const leadIndexRef = React.useRef(0);
    const cycleTimerRef = React.useRef(0);
    const transitionTRef = React.useRef(0); // 0..1
    const inTransitionRef = React.useRef(false);
    const prevLeadIndexRef = React.useRef(-1); // -1 = first reveal
    const arcSideRef = React.useRef(1); // which side the lead arcs toward (+1/-1)
    // Smoothed shared-blob footprint — eased toward target with a time
    // constant so when the "settled cards" set changes (card joins/leaves
    // during a transition) the blob doesn't snap.
    const fanBlobWRef = React.useRef(0);
    const fanBlobHRef = React.useRef(0);
    const fanBlobInitRef = React.useRef(false);
    /* ---- One-time setup: renderer, scene, camera, lights. ---- */
    React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        const renderer = new THREE.WebGLRenderer({
            canvas,
            antialias: true,
            alpha: true,
            premultipliedAlpha: false,
            powerPreference: 'high-performance',
        });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.0;
        renderer.setClearColor(0x000000, 0);
        rendererRef.current = renderer;
        const scene = new THREE.Scene();
        scene.background = null;
        sceneRef.current = scene;
        const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 50);
        camera.position.set(0, 0.4, 5.6);
        camera.lookAt(0, 0, 0);
        cameraRef.current = camera;
        // Warm key + cool fill.
        const key = new THREE.DirectionalLight(new THREE.Color(keyColor), 1.0);
        key.position.set(-2.5, 3.0, 3.2);
        scene.add(key);
        keyLightRef.current = key;
        const fill = new THREE.DirectionalLight(new THREE.Color(fillColor), 0.5);
        fill.position.set(2.4, -1.4, 2.8);
        scene.add(fill);
        fillLightRef.current = fill;
        const hemi = new THREE.HemisphereLight(0xfff3e0, 0x40363a, 0.45);
        scene.add(hemi);
        // Shared shadow texture.
        const shCv = makeCardShadow();
        const shTex = new THREE.CanvasTexture(shCv);
        shTex.colorSpace = THREE.SRGBColorSpace;
        shTex.minFilter = THREE.LinearFilter;
        shTex.magFilter = THREE.LinearFilter;
        shTex.generateMipmaps = false;
        shadowTexRef.current = shTex;
        // Cards group.
        const cardsGroup = new THREE.Group();
        scene.add(cardsGroup);
        cardsGroupRef.current = cardsGroup;
        // Single shared shadow blob beneath the entire fan. One soft alpha-
        // blended quad instead of one-per-card means overlapping cards never
        // produce cumulative "double dark" patches — the shadow reads as a
        // single diffuse contact pool. A second smaller shadow rides the
        // leaving lead card (handled per-frame).
        const fanShadowGeom = new THREE.PlaneGeometry(1, 1);
        const fanShadowMat = new THREE.MeshBasicMaterial({
            map: shTex,
            transparent: true,
            depthWrite: false,
            opacity: 0.0, // driven each frame from shadowStrength
            color: new THREE.Color(0x000000),
        });
        const fanShadowMesh = new THREE.Mesh(fanShadowGeom, fanShadowMat);
        fanShadowMesh.rotation.x = -Math.PI / 2;
        fanShadowMesh.position.y = -1.04;
        fanShadowMesh.renderOrder = -1000;
        cardsGroup.add(fanShadowMesh);
        fanShadowRef.current = fanShadowMesh;
        fanShadowMatRef.current = fanShadowMat;
        pmremRef.current = new THREE.PMREMGenerator(renderer);
        pmremRef.current.compileEquirectangularShader();
        startMsRef.current = performance.now();
        return () => {
            renderer.dispose();
            pmremRef.current?.dispose();
            pmremRef.current = null;
            envRTRef.current?.dispose();
            envRTRef.current = null;
            shadowTexRef.current?.dispose();
            shadowTexRef.current = null;
            if (fanShadowRef.current) {
                fanShadowRef.current.geometry.dispose();
                fanShadowRef.current.material.dispose();
                fanShadowRef.current = null;
                fanShadowMatRef.current = null;
            }
            for (const t of screenTexturesRef.current)
                t?.dispose();
            screenTexturesRef.current = [];
            for (const c of cardsRef.current) {
                c.card.material.dispose();
                c.shadow.material.dispose();
                c.geom.dispose();
                c.shadowGeom.dispose();
            }
            cardsRef.current = [];
            rendererRef.current = null;
            sceneRef.current = null;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    /* Resize. */
    React.useEffect(() => {
        const renderer = rendererRef.current;
        const camera = cameraRef.current;
        if (!renderer || !camera)
            return;
        const w = Math.max(1, Math.floor(size.width));
        const h = Math.max(1, Math.floor(size.height));
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
    }, [size.width, size.height]);
    /* HDRI rebuild when key / fill colors change. */
    React.useEffect(() => {
        const renderer = rendererRef.current;
        const scene = sceneRef.current;
        const pmrem = pmremRef.current;
        if (!renderer || !scene || !pmrem)
            return;
        const cv = makeStudioEnv(keyColor, fillColor);
        const eqTex = new THREE.CanvasTexture(cv);
        eqTex.mapping = THREE.EquirectangularReflectionMapping;
        eqTex.colorSpace = THREE.SRGBColorSpace;
        const rt = pmrem.fromEquirectangular(eqTex);
        eqTex.dispose();
        envRTRef.current?.dispose();
        envRTRef.current = rt;
        scene.environment = rt.texture;
        envLoadedRef.current = true;
    }, [keyColor, fillColor]);
    /* Live light color updates. */
    React.useEffect(() => {
        keyLightRef.current?.color.set(keyColor);
        fillLightRef.current?.color.set(fillColor);
    }, [keyColor, fillColor]);
    /* Load all screenshot textures. */
    React.useEffect(() => {
        const loader = new THREE.TextureLoader();
        loader.setCrossOrigin('anonymous');
        let cancelled = false;
        // Readiness gating: count the real (non-empty) URLs and flip the gate
        // true once they've ALL settled — success or error — so readiness can
        // never hang. No real URLs → release the gate immediately.
        const total = screenshots.filter((u) => !!u).length;
        let settled = 0;
        const markSettled = () => {
            settled += 1;
            if (settled >= total)
                setAssetReady(true);
        };
        if (total === 0)
            setAssetReady(true);
        screenshots.forEach((url, idx) => {
            if (!url)
                return;
            loader.load(url, (tex) => {
                markSettled();
                if (cancelled) {
                    tex.dispose();
                    return;
                }
                tex.colorSpace = THREE.SRGBColorSpace;
                tex.minFilter = THREE.LinearMipmapLinearFilter;
                tex.magFilter = THREE.LinearFilter;
                tex.generateMipmaps = true;
                tex.anisotropy = 8;
                tex.needsUpdate = true;
                screenTexturesRef.current[idx]?.dispose();
                screenTexturesRef.current[idx] = tex;
                const img = tex.image;
                const iw = img?.naturalWidth || img?.width || 0;
                const ih = img?.naturalHeight || img?.height || 0;
                const aspectHW = iw > 0 && ih > 0 ? ih / iw : 1 / DEFAULT_ASPECT_WH;
                screenAspectsRef.current[idx] = aspectHW;
                const c = cardsRef.current[idx];
                if (c) {
                    c.mat.map = tex;
                    c.mat.emissiveMap = tex;
                    c.mat.color.set('#ffffff');
                    c.mat.needsUpdate = true;
                    // Rebuild this card's geometry to match its true aspect.
                    const newGeom = buildRoundedRect(aspectHW, cardCornerRadius, 12);
                    c.geom.dispose();
                    c.geom = newGeom;
                    c.card.geometry = newGeom;
                    c.aspectHW = aspectHW;
                    // Resize shadow geometry to match aspect.
                    const newShadowGeom = new THREE.PlaneGeometry(1, 1);
                    c.shadowGeom.dispose();
                    c.shadowGeom = newShadowGeom;
                    c.shadow.geometry = newShadowGeom;
                }
            }, undefined, () => {
                /* swallow; card stays dark */
                markSettled();
            });
        });
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [screenshots]);
    /* Build / rebuild cards when count / corner-radius changes. */
    React.useEffect(() => {
        const cardsGroup = cardsGroupRef.current;
        const shadowTex = shadowTexRef.current;
        if (!cardsGroup || !shadowTex)
            return;
        const n = Math.max(MIN_CARDS, Math.min(MAX_CARDS, Math.round(cardCount)));
        // Tear down old.
        for (const c of cardsRef.current) {
            cardsGroup.remove(c.root);
            cardsGroup.remove(c.shadow);
            c.card.material.dispose();
            c.shadow.material.dispose();
            c.geom.dispose();
            c.shadowGeom.dispose();
        }
        cardsRef.current = [];
        for (let i = 0; i < n; i++) {
            const root = new THREE.Group();
            const existing = screenTexturesRef.current[i] ?? null;
            const mat = new THREE.MeshStandardMaterial({
                color: existing ? new THREE.Color(0xffffff) : new THREE.Color(0x1a1d24),
                map: existing,
                emissive: new THREE.Color(0xffffff),
                emissiveIntensity: screenBrightness,
                emissiveMap: existing,
                metalness: 0.0,
                roughness: 0.55,
                envMapIntensity: 0.45,
                side: THREE.DoubleSide,
                transparent: true,
                opacity: 1,
            });
            const aspectHW = screenAspectsRef.current[i] ?? 1 / DEFAULT_ASPECT_WH;
            const geom = buildRoundedRect(aspectHW, cardCornerRadius, 12);
            const cardMesh = new THREE.Mesh(geom, mat);
            cardMesh.userData.cardIdx = i;
            root.add(cardMesh);
            // Shadow on the ground — separate PlaneGeometry positioned below
            // the card. Parented to the cards group.
            const shadowGeom = new THREE.PlaneGeometry(1, 1);
            const shadowMat = new THREE.MeshBasicMaterial({
                map: shadowTex,
                transparent: true,
                depthWrite: false,
                opacity: shadowStrength,
                color: new THREE.Color(0x000000),
            });
            const shadowMesh = new THREE.Mesh(shadowGeom, shadowMat);
            shadowMesh.rotation.x = -Math.PI / 2;
            shadowMesh.position.y = -1.04;
            cardsGroup.add(shadowMesh);
            cardsGroup.add(root);
            const entry = {
                root,
                card: cardMesh,
                shadow: shadowMesh,
                mat,
                geom,
                shadowGeom,
                shadowMat,
                aspectHW,
                posX: 0, posY: -1.8, posZ: 0,
                rotZ: 0, scl: 0.85, opa: 0,
                vX: 0, vY: 0, vZ: 0,
                vRotZ: 0, vScl: 0, vOpa: 0,
                initialized: false,
            };
            cardsRef.current.push(entry);
        }
        // Reset loop state on rebuild.
        leadIndexRef.current = 0;
        prevLeadIndexRef.current = -1; // sentinel: no exiting card yet
        cycleTimerRef.current = 0;
        transitionTRef.current = 0;
        inTransitionRef.current = false;
        arcSideRef.current = 1;
        elapsedRef.current = 0;
        fanBlobInitRef.current = false;
        fanBlobWRef.current = 0;
        fanBlobHRef.current = 0;
    }, [cardCount, cardCornerRadius]);
    /* Live update — emissive / shadow opacity without rebuild. */
    React.useEffect(() => {
        for (const c of cardsRef.current) {
            c.mat.emissiveIntensity = screenBrightness;
            // Don't blow away the active per-frame opacity here — shadow
            // opacity is recomputed every frame from shadowStrength.
        }
    }, [screenBrightness]);
    React.useEffect(() => {
        // shadowStrength handled in the rAF loop.
    }, [shadowStrength]);
    useHeroAnimationFrame(rootRef, ({ delta }) => {
        const renderer = rendererRef.current;
        const scene = sceneRef.current;
        const camera = cameraRef.current;
        const cardsGroup = cardsGroupRef.current;
        if (!renderer || !scene || !camera || !cardsGroup)
            return;
        const now = performance.now();
        if (!envLoadedRef.current && now - startMsRef.current < 1500) {
            renderer.setClearColor(0x000000, 0);
            renderer.clear();
            return;
        }
        const dt = reducedMotion ? 0 : Math.min(delta, 0.05);
        elapsedRef.current += dt;
        // Apply group offset.
        cardsGroup.position.x = groupOffsetX;
        cardsGroup.position.y = groupOffsetY;
        // Pointer parallax (whole-scene yaw + pitch).
        const px = (input?.x ?? 0.5) * 2 - 1;
        const py = (input?.y ?? 0.5) * 2 - 1;
        const targetYaw = -px * (Math.PI / 28) * pointerParallax;
        const targetPitch = py * (Math.PI / 40) * pointerParallax;
        const ease = 1 - Math.exp(-Math.max(0.001, delta) * 7.5);
        yawRef.current += (targetYaw - yawRef.current) * ease;
        pitchRef.current += (targetPitch - pitchRef.current) * ease;
        cardsGroup.rotation.y = yawRef.current;
        cardsGroup.rotation.x = pitchRef.current;
        // Ambient float (whole-composition gentle bob).
        const fx = ambientFloat * 0.02 * Math.sin(elapsedRef.current * 0.7 + 1.1);
        const fy = ambientFloat * 0.025 * Math.sin(elapsedRef.current * 0.9);
        const cards = cardsRef.current;
        const N = cards.length;
        if (N === 0) {
            renderer.render(scene, camera);
            return;
        }
        // ----- Loop state machine -----
        const dur = Math.max(0.05, transitionDuration);
        if (!reducedMotion) {
            if (inTransitionRef.current) {
                transitionTRef.current += dt / dur;
                if (transitionTRef.current >= 1) {
                    transitionTRef.current = 1;
                    inTransitionRef.current = false;
                    prevLeadIndexRef.current = leadIndexRef.current;
                    cycleTimerRef.current = 0;
                }
            }
            else {
                cycleTimerRef.current += dt;
                if (cycleTimerRef.current >= cycleInterval) {
                    prevLeadIndexRef.current = leadIndexRef.current;
                    leadIndexRef.current = (leadIndexRef.current + 1) % N;
                    transitionTRef.current = 0;
                    inTransitionRef.current = true;
                    cycleTimerRef.current = 0;
                    arcSideRef.current = -arcSideRef.current;
                }
            }
        }
        else {
            inTransitionRef.current = false;
            transitionTRef.current = 1;
        }
        const leadIndex = leadIndexRef.current;
        const prevLeadIndex = prevLeadIndexRef.current;
        const T = transitionTRef.current; // 0..1
        const arcSide = arcSideRef.current;
        // Spring constants — critically damped feel with a touch of energy.
        // omega: natural frequency (rad/s). zeta: damping ratio.
        // Tuned so a transition step settles roughly within `transitionDuration`.
        const omega = (2 * Math.PI) / Math.max(0.18, dur * 0.9);
        const zeta = 0.85;
        const stepSpring = (x, v, target, dtLocal) => {
            // Semi-implicit Euler integration of a critically-damped spring.
            const a = -2 * zeta * omega * v - omega * omega * (x - target);
            const nv = v + a * dtLocal;
            const nx = x + nv * dtLocal;
            return [nx, nv];
        };
        for (let i = 0; i < N; i++) {
            const c = cards[i];
            const curSlot = (i - leadIndex + N) % N;
            const curPose = computeSlotPose(curSlot, N, fanAmount);
            // Per-card stagger: deeper slots receive their target a hair later,
            // producing a wavelike ripple. Bound the delay so the effect is
            // always subtle (max ~12% of the transition).
            const staggerFrac = inTransitionRef.current
                ? Math.min(0.12, 0.018 * curSlot)
                : 0;
            const Tstag = Math.max(0, Math.min(1, (T - staggerFrac) / Math.max(0.0001, 1 - staggerFrac)));
            let target;
            let targetOpacity = 1;
            if (!inTransitionRef.current && prevLeadIndex >= 0) {
                // Steady state — sit at rest.
                target = curPose;
            }
            else if (inTransitionRef.current && i === prevLeadIndex && prevLeadIndex >= 0) {
                // Leaving lead — follow a single C1-continuous cubic Bezier
                // arc. Reparametrize global progress through easeInOutCubic so
                // the bezier parameter itself moves with eased velocity
                // (slow start, fastest at the apex, slow settle).
                const tBez = easeInOutCubic(Tstag);
                target = computeLeadTransitionPose(tBez, N, fanAmount, arcSide);
            }
            else {
                // All other cards shift one slot forward toward the lead.
                // Their previous slot is well-defined; blend prev→cur with a
                // smoothstep so the *target* moves smoothly. The spring then
                // trails this target, layering its own dynamics on top.
                if (prevLeadIndex < 0) {
                    // Initial reveal — target is the rest pose.
                    target = curPose;
                }
                else {
                    const prevSlot = (i - prevLeadIndex + N) % N;
                    const prevPose = computeSlotPose(prevSlot, N, fanAmount);
                    const u = smoothstep01(Tstag);
                    target = {
                        x: prevPose.x + (curPose.x - prevPose.x) * u,
                        y: prevPose.y + (curPose.y - prevPose.y) * u,
                        z: prevPose.z + (curPose.z - prevPose.z) * u,
                        rotZ: prevPose.rotZ + (curPose.rotZ - prevPose.rotZ) * u,
                        scale: prevPose.scale + (curPose.scale - prevPose.scale) * u,
                        opacity: 1,
                    };
                }
            }
            targetOpacity = target.opacity;
            // First-frame seeding — on rebuild we want cards to rise from
            // below into their slots, not pop into existence at target.
            if (!c.initialized) {
                c.posX = target.x;
                c.posY = target.y - 1.8;
                c.posZ = target.z;
                c.rotZ = target.rotZ;
                c.scl = target.scale * 0.9;
                c.opa = 0;
                c.vX = c.vY = c.vZ = c.vRotZ = c.vScl = c.vOpa = 0;
                c.initialized = true;
            }
            if (reducedMotion) {
                // Snap to steady-state pose.
                c.posX = curPose.x;
                c.posY = curPose.y;
                c.posZ = curPose.z;
                c.rotZ = curPose.rotZ;
                c.scl = curPose.scale;
                c.opa = 1;
                c.vX = c.vY = c.vZ = c.vRotZ = c.vScl = c.vOpa = 0;
            }
            else {
                // Sub-step the integrator if dt is large, so springs stay
                // stable across long frames (tab refocus etc).
                let remaining = dt;
                const MAX_STEP = 1 / 90;
                while (remaining > 0) {
                    const step = Math.min(remaining, MAX_STEP);
                    [c.posX, c.vX] = stepSpring(c.posX, c.vX, target.x, step);
                    [c.posY, c.vY] = stepSpring(c.posY, c.vY, target.y, step);
                    [c.posZ, c.vZ] = stepSpring(c.posZ, c.vZ, target.z, step);
                    [c.rotZ, c.vRotZ] = stepSpring(c.rotZ, c.vRotZ, target.rotZ, step);
                    [c.scl, c.vScl] = stepSpring(c.scl, c.vScl, target.scale, step);
                    [c.opa, c.vOpa] = stepSpring(c.opa, c.vOpa, targetOpacity, step);
                    remaining -= step;
                }
            }
            c.root.position.set(c.posX + fx, c.posY + fy, c.posZ);
            c.root.rotation.z = c.rotZ;
            c.root.scale.setScalar(c.scl * cardScale);
            c.mat.opacity = Math.max(0, Math.min(1, c.opa));
            // Per-card shadow: only the LEAVING lead card during a
            // transition uses its own travelling shadow (so the airborne
            // card carries its own contact pool as it arcs over). All other
            // cards delegate to the shared fan-shadow blob below — this
            // eliminates the cumulative dark patches that appeared where
            // multiple per-card shadows overlapped.
            //
            // IMPORTANT: the shadow is PINNED TO THE GROUND. Only X and Z
            // follow the card's pose. As the card rises, the shadow grows
            // larger, softer and dimmer (light source from above model),
            // but its Y stays at the floor plane.
            const isLeavingLead = inTransitionRef.current && i === prevLeadIndex && prevLeadIndex >= 0;
            if (isLeavingLead) {
                const cardWorldH = cardScale * c.aspectHW * c.scl;
                const cardWorldW = cardScale * c.scl;
                // Card Y is measured against the floor plane at y = -1.04.
                const heightAboveGround = Math.max(0, c.posY + 1.04);
                // Normalised height for the apex (~3.0 units above ground).
                const hNorm = Math.min(1, heightAboveGround / 3.0);
                // As height grows, shadow spreads wider and fades softer.
                const spread = 1.0 + hNorm * 1.6;
                const heightFade = Math.max(0.0, 1 - hNorm * 0.85);
                // Cap at a modest peak — this is layered ON TOP of the
                // shared fan shadow, so it must not stack visibly.
                const shadowOp = shadowStrength * 0.45 * c.opa * heightFade;
                c.shadowMat.opacity = Math.max(0, shadowOp);
                c.shadow.scale.set(cardWorldW * 1.7 * spread, cardWorldH * 1.05 * spread, // Y axis 0.6x of X (elliptical)
                1);
                // Y is PINNED to the floor — only X/Z follow the card.
                c.shadow.position.set(c.posX + fx, -1.04, c.posZ);
                c.shadow.visible = true;
            }
            else {
                c.shadowMat.opacity = 0;
                c.shadow.visible = false;
            }
        }
        // Shared fan shadow — one large soft pool centred on the cards
        // group, sized to cover the full fan footprint. Computed from the
        // SETTLED cards only (excluding any card currently transitioning),
        // so the blob doesn't dilate/contract as the lead arcs overhead.
        // Smoothed with an exponential ease so when a card joins/leaves the
        // settled set the blob's footprint glides over ~200ms instead of
        // snapping.
        const fanShadowMesh = fanShadowRef.current;
        const fanShadowMat = fanShadowMatRef.current;
        if (fanShadowMesh && fanShadowMat) {
            // Footprint derived from SETTLED cards only — exclude the
            // leaving lead so its airborne pose can't expand the blob.
            let maxAbsX = 0;
            let any = false;
            for (let i = 0; i < N; i++) {
                const isLeaving = inTransitionRef.current && i === prevLeadIndex && prevLeadIndex >= 0;
                if (isLeaving)
                    continue;
                const curSlot = (i - leadIndex + N) % N;
                const p = computeSlotPose(curSlot, N, fanAmount);
                if (Math.abs(p.x) > maxAbsX)
                    maxAbsX = Math.abs(p.x);
                any = true;
            }
            if (!any) {
                // Degenerate (every card transitioning) — fall back to all.
                for (let s = 0; s < N; s++) {
                    const p = computeSlotPose(s, N, fanAmount);
                    if (Math.abs(p.x) > maxAbsX)
                        maxAbsX = Math.abs(p.x);
                }
            }
            const cardW = cardScale;
            const cardH = cardScale * (cardsRef.current[0]?.aspectHW ?? 0.56);
            const targetW = (maxAbsX * 2 + cardW) * 1.35;
            const targetH = cardH * 1.6;
            // Smooth toward target with ~200ms time constant.
            if (!fanBlobInitRef.current) {
                fanBlobWRef.current = targetW;
                fanBlobHRef.current = targetH;
                fanBlobInitRef.current = true;
            }
            else {
                const tau = 0.2; // seconds
                const k = 1 - Math.exp(-Math.max(0.0001, dt) / tau);
                fanBlobWRef.current += (targetW - fanBlobWRef.current) * k;
                fanBlobHRef.current += (targetH - fanBlobHRef.current) * k;
            }
            fanShadowMesh.scale.set(fanBlobWRef.current, fanBlobHRef.current, 1);
            fanShadowMesh.position.set(fx * 0.5, -1.04, -0.02);
            // Modest peak so even when the airborne shadow passes overhead
            // the combined alpha stays well below 1.
            fanShadowMat.opacity = Math.max(0, shadowStrength * 0.5);
        }
        // Deterministic render-order during transitions. The leaving card
        // stays ABOVE the fan while the rest of the stack clears, then
        // descends INTO the back once its delayed z motion has started.
        for (let i = 0; i < N; i++) {
            const c = cards[i];
            const curSlot = (i - leadIndex + N) % N;
            let order;
            if (inTransitionRef.current && i === prevLeadIndex && prevLeadIndex >= 0) {
                if (T < 0.78) {
                    // Rising / above the fan — draw on top.
                    order = 200;
                }
                else {
                    // Descending into the back slot — draw behind.
                    order = -10;
                }
            }
            else {
                order = 100 - curSlot;
            }
            c.card.renderOrder = order;
            c.shadow.renderOrder = -curSlot;
        }
        renderer.render(scene, camera);
    });
    return (_jsx("canvas", { ref: canvasRef, className: "crazygl-fs-canvas", "aria-hidden": "true", style: transparentBackground ? { background: 'transparent' } : undefined }));
}
const FanStackStageLazy = React.memo(FanStackStage);
function AppScreenshotFanStackHero(props) {
    const { size, input, seed: _seed, reducedMotion, rootRef, screenshot1 = 'https://crazygl.com/samples/screenshot-dashboard-light.avif', screenshot2 = 'https://crazygl.com/samples/screenshot-dashboard-dark.avif', screenshot3 = 'https://crazygl.com/samples/screenshot-video-editor-light.avif', screenshot4 = 'https://crazygl.com/samples/screenshot-dashboard-dark-2.avif', screenshot5 = 'https://crazygl.com/samples/screenshot-video-editor-dark.avif', screenshot6 = 'https://crazygl.com/samples/screenshot-dashboard-light.avif', screenshot7 = 'https://crazygl.com/samples/screenshot-dashboard-dark.avif', cardCount = 6, cardScale = 1.4, cardCornerRadius = 0.07, fanAmount = 0.74, cycleInterval = 1.5, transitionDuration = 0.95, pointerParallax = 0.4, ambientFloat = 0.3, keyColor = '#ffe4b8', fillColor = '#a8c8ff', screenBrightness = 0.42, shadowStrength = 0.55, bgTop = '#fff3e6', bgBottom = '#fad1d4', transparentBackground = false, contentAlign = 'start', paddingX = 64, paddingY = 48, groupOffsetX = 0.9, groupOffsetY = -0.05, } = props;
    const content = useContent(props);
    useHeroReady(props);
    const [mounted, setMounted] = React.useState(false);
    React.useEffect(() => setMounted(true), []);
    const align = contentAlign === 'end'
        ? { justifyContent: 'flex-end', textAlign: 'right' }
        : contentAlign === 'center'
            ? { justifyContent: 'center', textAlign: 'center' }
            : { justifyContent: 'flex-start', textAlign: 'left' };
    const screenshots = React.useMemo(() => [
        screenshot1,
        screenshot2,
        screenshot3,
        screenshot4,
        screenshot5,
        screenshot6,
        screenshot7,
    ].slice(0, Math.max(MIN_CARDS, Math.min(MAX_CARDS, Math.round(cardCount)))), [
        screenshot1,
        screenshot2,
        screenshot3,
        screenshot4,
        screenshot5,
        screenshot6,
        screenshot7,
        cardCount,
    ]);
    const stageBg = transparentBackground
        ? 'transparent'
        : `radial-gradient(120% 80% at 50% 20%, ${bgTop} 0%, ${bgBottom} 70%, ${bgBottom} 100%)`;
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { style: {
                    position: 'absolute',
                    inset: 0,
                    zIndex: 0,
                    overflow: 'hidden',
                    background: stageBg,
                }, children: mounted ? (_jsx(FanStackStageLazy, { rootRef: rootRef, size: size, input: input, reducedMotion: reducedMotion, screenshots: screenshots, cardCount: cardCount, cardScale: cardScale, cardCornerRadius: cardCornerRadius, fanAmount: fanAmount, cycleInterval: cycleInterval, transitionDuration: transitionDuration, pointerParallax: pointerParallax, ambientFloat: ambientFloat, keyColor: keyColor, fillColor: fillColor, screenBrightness: screenBrightness, shadowStrength: shadowStrength, transparentBackground: transparentBackground, groupOffsetX: groupOffsetX, groupOffsetY: groupOffsetY })) : null }), _jsx("crazygl-content", { style: {
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    zIndex: 1,
                    pointerEvents: 'none',
                    padding: `${paddingY}px ${paddingX}px`,
                    ...align,
                }, children: _jsx("div", { className: "crazygl-fs-content", children: content.node }) })] }));
}
export { metadata };
export default function AppScreenshotFanStack(props) {
    return _jsx(CrazyGLWrapper, { hero: AppScreenshotFanStackHero, metadata: metadata, ...props });
}
