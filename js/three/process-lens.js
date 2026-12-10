/* ==========================================================================
   LSC Creative: the cinema lens in Process (data-fx-scene="process-lens")
   --------------------------------------------------------------------------
   The lens sits in a band at the top of `.process-right`, above "The
   Process." Scrolling through the section takes it apart in three stages,
   synced to the timeline nodes 01-03, and back together on the way up:

     01  the barrel separates along its axis
     02  the glass elements slide out of both ends and fan toward the camera
     03  the gap widens, the iris turns to face the camera and opens

   The camera follows like a product film: a 3/4 view of the engraved front
   when assembled, turning to a side view and pulling back as it opens up.

   Hover (mouse) or tap (touch) a process card: its part of the lens moves
   toward the camera with a rust rim light (01 barrel, 02 glass, 03 iris).
   The card's own behaviour (js/main.js) is untouched; this only watches the
   `is-hovered` class it sets. Each stage's timeline node gets `fx-stage-on`.

   States:
     desktop        full detail, glass transmission, 4x MSAA, slow sway
     touch          low detail, 1.5x pixel ratio (governor), no sway, draws
                    only when something moves
     phone width    low detail (at mount) and 1.5x pixel ratio, mouse or touch
     light surface  (white section, >768px) no bloom; dark object, studio
                    highlights. Phones show the section dark: dark studio.
     reduced motion no scrubbing, sway or easing: each new pose is a still,
                    crossfaded from the last one
     off-screen     paused by the governor
     no WebGL / failure: the band collapses (css/effects.css)

   Nothing is measured per frame: the band's position is cached on resize,
   load and any change of the page's height.
   ========================================================================== */

import { processLens as P, lens as LT, surface as SURF, bezier, media } from './tokens.js';

const DEG = Math.PI / 180;
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const lerp = (a, b, t) => a + (b - a) * t;
const GROUPS = ['barrel', 'glass', 'blades'];      // card 01, 02, 03

export async function mount(el, { THREE, governor, tier }) {
  const section = el.closest('section') || document.body;
  const cards = [...section.querySelectorAll('.process-card')];
  const nodes = [...section.querySelectorAll('.process-timeline-node')];
  const { quality } = governor;
  const detail = tier.touch || tier.phone ? 'low' : 'high';
  const stageEase = bezier(P.stageEase);
  const surfaceNow = () => (media.phone.matches ? 'dark' : 'light');
  // Phone widths draw at most 1.5x whatever the input (P2; 1x was jagged on 2x
  // screens, design review). Elsewhere the governor decides.
  const dprNow = () => (media.phone.matches ? Math.min(quality.dpr, P.dprPhone) : quality.dpr);
  let surface = surfaceNow();

  const [{ createPost }, { createLens }] = await Promise.all([import('./post.js'), import('./lens-model.js')]);

  const canvas = document.createElement('canvas');
  canvas.className = 'fx-canvas fx-process-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  const snap = document.createElement('canvas');     // reduced motion: the pose we are fading from
  snap.className = 'fx-process-snap';
  snap.setAttribute('aria-hidden', 'true');
  el.append(canvas, snap);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: true, powerPreference: 'high-performance' });
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.setPixelRatio(dprNow());

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(P.fov, 1, 0.05, 60);
  // A failure while building gives the WebGL context back; the loader marks `fx-failed`.
  let model = null, post = null;
  const samples = P.msaa[detail];
  try {
    model = await createLens(THREE, renderer, { detail, surface });
    post = await createPost(THREE, renderer, scene, camera, { surface, quality, samples });
  } catch (err) {
    if (post) post.dispose();
    if (model) model.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
    snap.remove();
    throw err;
  }
  scene.add(model.root);
  function applyLook() {
    scene.environment = model.env;
    scene.environmentIntensity = model.envIntensity;
    renderer.toneMappingExposure = model.exposure;
  }
  applyLook();

  /* --- Layout (cached) --------------------------------------------------- */
  let dirty = true;                                  // something changed: draw next frame
  let w = 0, h = 0, docMid = 0, vh = window.innerHeight;

  // Where the band's centre is in the document, ignoring transforms: the
  // panel's scroll reveal (main.css .proc-reveal) moves it by up to 28px,
  // which must not shift the stages.
  function measure() {
    let y = el.offsetHeight / 2, n = el;
    while (n && n !== section) { y += n.offsetTop; n = n.offsetParent; }
    docMid = n === section
      ? section.getBoundingClientRect().top + window.scrollY + y
      : el.getBoundingClientRect().top + window.scrollY + el.offsetHeight / 2;
    vh = window.innerHeight;
  }

  // Resize the canvas only when the band's size really changed: setting a
  // canvas's size clears it, and reallocates the post targets.
  function layout() {
    measure();
    const nw = Math.max(1, el.clientWidth), nh = Math.max(1, el.clientHeight);
    if (nw === w && nh === h) return;
    w = nw; h = nh;
    renderer.setSize(w, h, false);
    post.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    dirty = true;
  }
  const roBand = new ResizeObserver(layout);         // the band itself
  roBand.observe(el);
  const roPage = new ResizeObserver(measure);        // page height changes above it: position only
  roPage.observe(document.body);
  window.addEventListener('resize', layout);
  model.onChange = () => { dirty = true; };          // e.g. the engraving font arrived late

  /* --- Inputs ------------------------------------------------------------ */
  let hovered = -1;
  const readHover = () => {
    const i = cards.findIndex((c) => c.classList.contains('is-hovered'));
    if (i !== hovered) { hovered = i; dirty = true; }
  };
  const mo = new MutationObserver(readHover);
  cards.forEach((c) => mo.observe(c, { attributes: true, attributeFilter: ['class'] }));

  const reduced = () => media.reduced.matches;
  const sways = () => !reduced() && document.body.classList.contains('is-mouse');

  // Raw scroll progress, 0..3 (one unit per stage).
  function scrollProgress() {
    const y = docMid - window.scrollY;
    return 3 * clamp01((P.scrollFrom * vh - y) / ((P.scrollFrom - P.scrollTo) * vh));
  }

  /* --- Pose -------------------------------------------------------------- */
  let p = scrollProgress();                          // eased progress, 0..3
  const hover = [0, 0, 0];                           // eased 0..1 per group
  let lastNodes = -1;

  const camDir = new THREE.Vector3();
  const camSide = new THREE.Vector3();
  const q = new THREE.Quaternion();

  function setNodes(prog) {
    const on = nodes.reduce((n, _, i) => n + (prog >= i + P.nodeOn ? 1 : 0), 0);
    if (on === lastNodes) return;
    lastNodes = on;
    nodes.forEach((nd, i) => nd.classList.toggle('fx-stage-on', i < on));
  }

  // Place every part for progress `prog` (0..3), hover amounts `hv` and time t.
  function pose(prog, hv, t) {
    const s1 = stageEase(clamp01(prog));
    const s2 = stageEase(clamp01(prog - 1));
    const s3 = stageEase(clamp01(prog - 2));
    const B = P.barrel, gap = P.gapExtra * s3;
    const { parts, base } = model;

    // Camera: 3/4 front -> side, eased over the first stage and a half.
    const turn = stageEase(clamp01(prog / 1.5));
    let yaw = lerp(P.pose.assembled.yaw, P.pose.exploded.yaw, turn);
    let pitch = lerp(P.pose.assembled.pitch, P.pose.exploded.pitch, turn);
    if (sways()) {
      const S = P.sway, ts = t / 1000;
      yaw += S.yawDeg * Math.sin(ts * 2 * Math.PI / S.periodS[0]);
      pitch += S.pitchDeg * Math.sin(ts * 2 * Math.PI / S.periodS[1]);
    }
    model.root.rotation.set(pitch * DEG, yaw * DEG, 0, 'YXZ');

    // Toward the camera, in the lens's own millimetre space (for hover pushes),
    // and the same direction with the axis taken out (sideways only).
    model.inner.updateWorldMatrix(true, false);
    model.inner.getWorldQuaternion(q).invert();
    camDir.set(0, 0, 1).applyQuaternion(q);
    camSide.copy(camDir).setY(0);
    if (camSide.lengthSq() > 1e-6) camSide.normalize();
    const push = (i) => P.hoverPush * hv[i];
    const D = model.dims;

    // 01 barrel
    const barrelOff = {
      mount: B.mount * s1 - gap, rear: B.rear * s1 - gap,
      focus: B.focus * s1 + gap, front: B.front * s1 + gap,
    };
    for (const k of ['mount', 'rear', 'focus', 'front']) {
      const o = parts[k];
      o.position.set(0, base[k] + barrelOff[k], 0).addScaledVector(camDir, push(0));
    }

    // 02 glass: first straight out along the axis, then, once clear of its
    // housing, a fan toward the camera. Nothing turns or lifts inside a bore.
    const frontEdge = D.frontFace + barrelOff.front, rearEdge = D.mountRear + barrelOff.mount;
    let lo = rearEdge, hi = frontEdge;
    parts.glass.forEach((g, i) => {
      const b = base.glass[i], out = P.glassOut[i];
      const side = out.z > 60 ? 1 : -1;
      const z = lerp(b.zf, out.z, s2) + side * gap;
      const zc = z - (b.zf - b.zc);
      const reach = b.r * Math.sin(Math.abs(out.turn) * DEG) + b.t / 2 + P.fanClear;
      const fan = stageEase(clamp01((side > 0 ? zc - frontEdge : rearEdge - zc) / reach));
      g.position.set(0, zc, -out.lift * fan);
      g.rotation.set(0, 0, out.turn * DEG * fan);
      // Hover: inside the lens the glass slides out along the axis; once out, toward the camera.
      // A barrel hover carries the glass still inside it.
      g.position.y += side * push(1) * (1 - fan);
      g.position.addScaledVector(camDir, push(1) * fan + push(0) * (1 - fan));
      lo = Math.min(lo, zc - b.t); hi = Math.max(hi, zc + b.t);
    });

    // 03 iris: turns to the camera and opens. It moves sideways on hover only
    // once the barrel has opened a gap around it; inside, it rides with the barrel.
    const irisZ = base.iris + (barrelOff.rear + barrelOff.focus) / 2;
    const irisFree = clamp01(((D.focusRear + barrelOff.focus) - (irisZ + D.irisHalf) - P.fanClear) / (2 * D.irisHalf));
    parts.iris.position.set(0, irisZ, -P.irisLift * s3)
      .addScaledVector(camSide, push(2) * irisFree)
      .addScaledVector(camDir, push(0) * (1 - irisFree));
    parts.iris.rotation.set(0, 0, -P.irisTurn * DEG * s3);
    model.setAperture(lerp(LT.aperture.closed, LT.aperture.open, s3));

    // Keep the whole thing centred as it spreads.
    model.inner.position.set(0, 0, 0);
    const mid = (lo + hi) / 2 * LT.scale;
    model.inner.position.z = -mid;                  // inner's axis is root +Z

    // Dolly: fit the assembled lens to the band's height, the spread to its width.
    const tanH = Math.tan(P.fov * DEG / 2);
    const halfLen = (hi - lo) / 2 * LT.scale;
    const F = P.frame, radius = F.radius;
    const sinY = Math.abs(Math.sin(yaw * DEG)), cosY = Math.abs(Math.cos(yaw * DEG));
    const halfW = halfLen * sinY + radius * cosY + F.padW;
    const halfH = radius + halfLen * cosY * Math.abs(Math.sin(pitch * DEG)) * F.pitchSpread + F.padH;
    const aspect = w / h;
    const dist = Math.max(halfH / (tanH * P.fill.height), halfW / (tanH * aspect * P.fill.width));
    camera.position.set(0, 0, dist + radius);
    camera.lookAt(0, 0, 0);

    const rimK = SURF[surface].rimIntensity;
    GROUPS.forEach((g, i) => model.setRim(g, hv[i] * rimK));
    model.update();
  }

  function draw(t) {
    post.render(t, 1);
  }

  /* --- Reduced motion: crossfade between stills -------------------------- */
  let shownKey = '';
  const sctx = snap.getContext('2d');
  function crossfade(nextProg, nextHover, t) {
    // Draw the old pose once more, keep it in the snapshot canvas, then fade it out over the new one.
    draw(t);
    snap.width = canvas.width;
    snap.height = canvas.height;
    sctx.clearRect(0, 0, snap.width, snap.height);
    sctx.drawImage(canvas, 0, 0);
    snap.style.transition = 'none';
    snap.style.opacity = '1';
    void snap.offsetWidth;                          // restart the transition (only on a pose change)
    snap.style.transition = `opacity ${P.poseMs()}ms ease`;
    snap.style.opacity = '0';
    pose(nextProg, nextHover, t);
    draw(t);
  }

  /* --- Frame ------------------------------------------------------------- */
  let stopped = false;
  let lastPose = null;

  function frame(dt, t) {
    if (stopped) return false;
    const target = scrollProgress();

    if (reduced()) {
      const stage = Math.round(target);             // whole stages only
      const hv = GROUPS.map((_, i) => (i === hovered ? 1 : 0));
      const key = stage + ':' + hovered;
      setNodes(stage);
      if (key === shownKey && !dirty) return false;
      const first = !shownKey;
      shownKey = key;
      dirty = false;
      p = stage;
      hv.forEach((v, i) => { hover[i] = v; });
      if (first) { pose(p, hover, t); draw(t); } else crossfade(p, hover, t);
      return true;
    }
    shownKey = '';

    // Scrub: ease toward the scroll target, time-based so 120 Hz matches 60 Hz.
    const k = 1 - Math.pow(1 - P.scrub, dt / (1000 / 60));
    p += (target - p) * k;
    if (Math.abs(target - p) < 0.0005) p = target;

    const step = dt / Math.max(1, P.hoverEase());
    for (let i = 0; i < 3; i++) {
      const goal = i === hovered ? 1 : 0;
      hover[i] = goal > hover[i] ? Math.min(goal, hover[i] + step) : Math.max(goal, hover[i] - step);
    }
    const hv = hover.map((v) => stageEase(v));
    setNodes(p);

    const moving = sways();
    const sig = [p, ...hv];
    const changed = !lastPose || sig.some((v, i) => Math.abs(v - lastPose[i]) > P.settle);
    if (!moving && !changed && !dirty) return false;   // nothing moved: nothing to draw
    lastPose = sig;
    dirty = false;
    pose(p, hv, t);
    draw(t);
    return true;
  }

  /* --- Quality, surface, lifecycle --------------------------------------- */
  function onQuality(q, s) {
    if (s === 'dpr') {
      renderer.setPixelRatio(dprNow());
      post.setPixelRatio(dprNow());
      layout();
    } else if (s === 'bloom') {
      post.setBloom(q.bloom);
    }
  }

  // The surface follows the phone breakpoint. A change that comes while a
  // swap is being built is picked up when it ends, so the lens always ends on
  // the viewport's surface. If the new post stack can't be built, the lens
  // stops (fx-failed) rather than keep a look that doesn't match.
  let swapping = false;
  async function onSurface() {
    if (stopped || swapping || surfaceNow() === surface) return;
    swapping = true;
    try {
      surface = surfaceNow();
      model.setSurface(surface);
      applyLook();
      renderer.setPixelRatio(dprNow());             // the new post stack takes the renderer's ratio
      const next = await createPost(THREE, renderer, scene, camera, { surface, quality, samples });
      if (stopped) { next.dispose(); return; }      // torn down while it was being built
      const old = post;
      post = next;
      old.dispose();
      post.setSize(w, h);
      dirty = true;
    } catch (err) {
      console.warn('[fx] process lens stopped:', err);
      stop(true);
      return;
    } finally {
      swapping = false;
    }
    onSurface();                                    // the breakpoint moved again meanwhile
  }
  media.phone.addEventListener('change', onSurface);

  function onWake() { layout(); }

  function dispose() {
    stopped = true;
    roBand.disconnect();
    roPage.disconnect();
    mo.disconnect();
    model.onChange = null;
    window.removeEventListener('resize', layout);
    media.phone.removeEventListener('change', onSurface);
    nodes.forEach((nd) => nd.classList.remove('fx-stage-on'));
    GROUPS.forEach((g) => model.setRim(g, 0));
    post.dispose();
    model.dispose();
    renderer.dispose();
    canvas.remove();
    snap.remove();
  }

  let unregister = () => {};
  function stop(failed) {
    if (stopped) return;
    stopped = true;
    unregister();
    if (failed) el.classList.add('fx-failed');
    dispose();
  }
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); stop(true); });

  layout();
  // At phone width the scene never goes above dprPhone, so the governor's
  // pixel-ratio steps start from there rather than from a ratio it never uses.
  const maxDpr = () => (media.phone.matches ? P.dprPhone : null);
  unregister = governor.register({ el, frame, onQuality, onWake, dispose, maxDpr });
}
