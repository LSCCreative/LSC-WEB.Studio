/* ==========================================================================
   LSC Creative: the cinema lens in Contact (data-fx-scene="contact-lens")
   --------------------------------------------------------------------------
   The lens Process took apart, assembled again and turning slowly on the
   centre of the `.contact-connector` hairline, between "Let's talk." and
   the enquiry button. Same model (lens-model.js), same post stack (post.js),
   on a dark surface, so bloom is allowed.

     idle            one turn every --fx-dur-orbit (20s) on a turntable seen
                     from a little above
     cursor (mouse)  the turntable leans toward the cursor, at most 15deg, eased
     Enquire hover   the engraved front ring glows rust (mouse hover or keyboard
                     focus on #contactEnquiryBtn; a tap does not); eases off on leave
     touch           turns on its own, never tilts; low detail, 1.5x pixel ratio (governor)
     reduced motion  a still pose (the 3/4 start, or wherever the turn was when
                     the setting changed): no turn, no tilt; the ring glow
                     still responds, as a colour change
     modal open      nothing drawn behind it; redrawn on close
     off-screen      paused by the governor
     <= 992px        the connector is a band above the CTA (css/effects.css,
                     P2): 150px lens on tablets, 120px on phones
     no WebGL / failure: the element is hidden (css/effects.css); the
                     hairline is today's hairline

   Nothing is measured per frame: the lens's centre is cached on resize and
   on any change of the page's height. Frames where nothing moved draw
   nothing (reduced motion, or a still cursor once the turn is stopped).
   ========================================================================== */

import { contactLens as C, lens as LT, bezier, easing, media } from './tokens.js';

const DEG = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export async function mount(el, { THREE, governor, tier }) {
  const { quality } = governor;
  const detail = tier.touch || tier.phone ? 'low' : 'high';
  const glowEase = bezier(easing.interactive);
  const btn = document.getElementById('contactEnquiryBtn');

  const [{ createPost }, { createLens }] = await Promise.all([import('./post.js'), import('./lens-model.js')]);

  const canvas = document.createElement('canvas');
  canvas.className = 'fx-canvas fx-contact-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  el.append(canvas);

  const dprOf = (q) => Math.min(q.dpr, C.dprMax);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: true, powerPreference: 'high-performance' });
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.setPixelRatio(dprOf(quality));

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(C.fov, 1, 0.05, 60);
  // A failure while building gives the WebGL context back; the loader marks `fx-failed`.
  let model = null, post = null;
  try {
    model = await createLens(THREE, renderer, { detail, surface: 'dark' });
    post = await createPost(THREE, renderer, scene, camera, { surface: 'dark', quality, samples: C.msaa[detail] });
  } catch (err) {
    if (post) post.dispose();
    if (model) model.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
    throw err;
  }
  scene.environment = model.env;
  scene.environmentIntensity = model.envIntensity;
  renderer.toneMappingExposure = model.exposure;

  // tilt (toward the cursor) > pitch (camera a little above) > root (the turn)
  const tilt = new THREE.Group();
  tilt.rotation.order = 'YXZ';
  const pitch = new THREE.Group();
  pitch.rotation.x = C.pitchDeg * DEG;
  tilt.add(pitch);
  pitch.add(model.root);
  model.inner.position.z = -C.sphere.centre * LT.scale;   // turn about the lens's middle
  scene.add(tilt);

  /* --- Layout (cached) --------------------------------------------------- */
  let dirty = true;
  let w = 0, h = 0, cx = 0, cy = 0;                  // lens centre, document coordinates

  function measure() {
    const r = el.getBoundingClientRect();
    cx = r.left + window.scrollX + r.width / 2;
    cy = r.top + window.scrollY + r.height / 2;
  }

  // Resize the canvas only when its box really changed (a resize clears it).
  function layout() {
    measure();
    const nw = Math.max(1, el.clientWidth), nh = Math.max(1, el.clientHeight);
    if (nw === w && nh === h) return;
    w = nw; h = nh;
    renderer.setSize(w, h, false);
    post.setSize(w, h);
    camera.aspect = w / h;
    // Fit the bounding sphere in the narrower direction, so every angle of the turn fits.
    const half = C.fov * DEG / 2;
    const halfMin = Math.min(half, Math.atan(Math.tan(half) * camera.aspect));
    const r = C.sphere.radius * LT.scale;
    camera.position.set(0, 0, r / Math.sin(halfMin) / C.fill);
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();
    dirty = true;
  }
  const roBox = new ResizeObserver(layout);
  roBox.observe(el);
  // Position only: content above moved (body height), or the row around the
  // connector changed (a late web font resizes the headline and slides it sideways).
  const roPage = new ResizeObserver(measure);
  roPage.observe(document.body);
  const row = el.closest('.contact-asymmetric-layout');
  if (row) [...row.children].forEach((c) => roPage.observe(c));
  if (document.fonts) document.fonts.ready.then(() => { if (!stopped) measure(); });
  window.addEventListener('resize', layout);
  model.onChange = () => { dirty = true; };          // engraving font arrived late

  /* --- Inputs ------------------------------------------------------------ */
  let mx = 0, my = 0, pointerIn = false;
  const onMove = (e) => { mx = e.clientX; my = e.clientY; pointerIn = true; };
  const onLeave = (e) => { if (!e.relatedTarget) pointerIn = false; };
  window.addEventListener('mousemove', onMove, { passive: true });
  document.addEventListener('mouseout', onLeave);

  // The ring glows while a mouse is over the button or it has visible
  // (keyboard) focus. A tap is neither: touch input sends emulated mouse
  // events with no matching leave, and focuses the button without
  // :focus-visible, so on touch the glow would otherwise stick on (P2 review).
  let glowOn = false, mouseOver = false;
  const focusSel = CSS.supports && CSS.supports('selector(:focus-visible)') ? ':focus-visible' : ':focus';
  const glowUpdate = () => { glowOn = mouseOver || btn.matches(focusSel); };
  const btnEnter = (e) => { if (e.pointerType === 'mouse') { mouseOver = true; glowUpdate(); } };
  const btnLeave = () => { mouseOver = false; glowUpdate(); };
  const btnEvents = [['pointerenter', btnEnter], ['pointerleave', btnLeave], ['focus', glowUpdate], ['blur', glowUpdate]];
  if (btn) btnEvents.forEach(([n, f]) => btn.addEventListener(n, f));

  // Durations come from CSS custom properties: read once, and again when the
  // reduced-motion setting changes, never per frame (a style read).
  let orbitMs = 1, glowMs = 1;
  const readDurations = () => {
    orbitMs = Math.max(1, C.orbit());
    glowMs = Math.max(1, C.ringGlow.ease());
  };
  readDurations();
  media.reduced.addEventListener('change', readDurations);

  const reduced = () => media.reduced.matches;
  const tilts = () => !reduced() && document.body.classList.contains('is-mouse');
  const covered = () => document.body.style.overflow === 'hidden';   // a modal is open (main.js)

  /* --- Frame ------------------------------------------------------------- */
  let turn = 0;                                      // ms of turn so far
  let tx = 0, ty = 0;                                // eased tilt, deg
  let glowP = 0;                                     // 0..1, linear in time
  let stopped = false, live = false;
  let last = null;

  function frame(dt, t) {
    if (stopped) return false;
    if (covered()) { dirty = true; return false; }  // behind an open modal: draw nothing, redraw on close
    const still = reduced();
    const step = Math.min(dt, 100);                  // a stall never jumps the turn

    // Tilt toward the cursor: where it is across the viewport, from the lens.
    let gx = 0, gy = 0;
    if (tilts() && pointerIn) {
      const reachX = window.innerWidth * C.tiltReach, reachY = window.innerHeight * C.tiltReach;
      gx = clamp((mx - (cx - window.scrollX)) / reachX, -1, 1) * C.tiltMaxDeg;
      gy = clamp((my - (cy - window.scrollY)) / reachY, -1, 1) * C.tiltMaxDeg;
    }
    if (still) { tx = gx; ty = gy; } else {
      const k = 1 - Math.pow(1 - C.tiltEase, step / (1000 / 60));
      tx += (gx - tx) * k;
      ty += (gy - ty) * k;
    }

    // Ring glow: a colour change, so it eases under reduced motion too.
    glowP = glowOn ? Math.min(1, glowP + dt / glowMs) : Math.max(0, glowP - dt / glowMs);
    const glow = C.ringGlow.idle + (C.ringGlow.hover - C.ringGlow.idle) * glowEase(glowP);

    if (!still) turn += step;
    const sig = [tx, ty, glow];
    const changed = !last || sig.some((v, i) => Math.abs(v - last[i]) > C.settle);
    if (still && !changed && !dirty) return false;   // still pose, nothing new: draw nothing
    last = sig;
    dirty = false;

    // Reduced motion holds the turn where it is (the 3/4 start pose on a first
    // visit), so switching the setting either way never jumps the lens.
    const yaw = C.startYawDeg + 360 * ((turn % orbitMs) / orbitMs);
    model.root.rotation.y = yaw * DEG;
    tilt.rotation.set(ty * DEG, tx * DEG, 0);        // cursor below: front leans down; right: right
    model.setRingGlow(glow);
    model.update();
    post.render(t, 1);

    if (!live) { live = true; canvas.classList.add('is-live'); }
    return true;
  }

  /* --- Quality, lifecycle ------------------------------------------------ */
  function onQuality(q, s) {
    if (s === 'dpr') {
      renderer.setPixelRatio(dprOf(q));
      post.setPixelRatio(dprOf(q));
      w = 0;                                         // force the resize at the new ratio
      layout();
    } else if (s === 'bloom') {
      post.setBloom(q.bloom);
    }
  }

  function onWake() { layout(); dirty = true; }

  function dispose() {
    stopped = true;
    roBox.disconnect();
    roPage.disconnect();
    model.onChange = null;
    window.removeEventListener('resize', layout);
    window.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseout', onLeave);
    media.reduced.removeEventListener('change', readDurations);
    if (btn) btnEvents.forEach(([n, f]) => btn.removeEventListener(n, f));
    post.dispose();
    model.dispose();
    renderer.dispose();
    canvas.remove();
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
  unregister = governor.register({ el, frame, onQuality, onWake, dispose, maxDpr: C.dprMax });
}
