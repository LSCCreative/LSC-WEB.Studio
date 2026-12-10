/* ==========================================================================
   LSC Creative: WebGL effect tokens
   --------------------------------------------------------------------------
   Every three.js scene reads its numbers from here; nothing is hard-coded in
   a scene file. Values shared with CSS (rust colour, durations) are read from
   css/effects.css at runtime, so each one is defined once.

   Philosophy: cinematic optics, restrained. If an intensity looks "visible as
   an effect", it is too high.
   ========================================================================== */

const css = (name, fallback) => {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
};
const ms = (name, fallback) => {
  const v = css(name, '');
  if (!v) return fallback;
  return v.endsWith('ms') ? parseFloat(v) : parseFloat(v) * 1000;
};

/* --- Device tier -------------------------------------------------------- */
// The queries behind the tier, shared so every file watches the same ones.
// Phone = the marketing site's 768px breakpoint (css/main.css, css/effects.css).
export const media = {
  reduced: matchMedia('(prefers-reduced-motion: reduce)'),
  phone:   matchMedia('(max-width: 768px)'),
  mouse:   matchMedia('(hover: hover) and (pointer: fine)'),   // js/device-context.js's is-mouse / is-touch
};

// A snapshot of the device now; body classes come from js/device-context.js.
export function tier() {
  const reduced = media.reduced.matches;
  const touch = document.body.classList.contains('is-touch');
  const phone = media.phone.matches;
  return { reduced, touch, phone, desktop: !touch && !phone };
}

/* --- Shared with CSS ---------------------------------------------------- */
export const color = {
  rust:    () => css('--fx-rust', '#B85444'),
  rustHot: () => css('--fx-rust-hot', '#E07A5F'),
  ember:   () => css('--fx-ember', '#2A0F0A'),
};

export const duration = {
  hover:     () => ms('--fx-dur-hover', 300),
  settle:    () => ms('--fx-dur-settle', 600),
  wipe:      () => ms('--fx-dur-wipe', 700),
  wipeIntro: () => ms('--fx-dur-wipe-intro', 900),
  pose:      () => ms('--fx-dur-pose', 500),
  orbit:     () => ms('--fx-dur-orbit', 20000),
};

// Same curves as css/effects.css, as [x1, y1, x2, y2] for a JS cubic-bezier.
export const easing = {
  out:         [0.16, 1, 0.3, 1],
  cinematic:   [0.22, 1, 0.36, 1],
  interactive: [0.25, 1, 0.5, 1],
  burn:        [0.65, 0, 0.35, 1],
};

// cubic-bezier(x1, y1, x2, y2) as a function of progress 0..1, like CSS.
export function bezier([x1, y1, x2, y2]) {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sx = (t) => ((ax * t + bx) * t + cx) * t;
  const sy = (t) => ((ay * t + by) * t + cy) * t;
  const dx = (t) => (3 * ax * t + 2 * bx) * t + cx;
  return (p) => {
    if (p <= 0) return 0;
    if (p >= 1) return 1;
    let t = p;
    for (let i = 0; i < 8; i++) {          // Newton: find t where x(t) = p
      const e = sx(t) - p;
      const d = dx(t);
      if (Math.abs(e) < 1e-5 || Math.abs(d) < 1e-6) break;
      t -= e / d;
    }
    return sy(Math.min(1, Math.max(0, t)));
  };
}

/* --- Renderer & governor ------------------------------------------------ */
export const render = {
  dprCapDesktop: 2,
  dprCapTouch:   1.5,     // 1 left the lens visibly jagged on 2x phones (design review); scenes cap lower where it buys nothing
  dprFloor:      0.75,     // lowest the governor may drop to
  antialias:     false,    // post stack handles edges; MSAA costs too much with video
};

export const governor = {
  frameBudgetMs:  22,      // rolling average above this = too slow
  sampleFrames:   60,      // window for the rolling average
  sampleWindowMs: 1000,    // ...or this much time, whichever fills first (slow devices)
  minSamples:     5,       // never judge on fewer frames than this
  cooldownMs:     2000,    // wait after a step before judging again
  // Steps, in order. Each is applied once; never stepped back up in a session.
  steps: ['dpr', 'bloom', 'heroLens'],
  dprStep:        0.25,    // pixel ratio drop per 'dpr' step, down to dprFloor
  lazyRootMargin: '100% 0px',  // load / wake a scene within ~1 viewport
  pauseRootMargin: '0px',      // a scene renders only while any of it is on screen
  maxFrameGapMs:  250,     // a longer gap is counted as this long (one stall can't swamp the average)
  // The budget never goes below the display's own pace: 30 Hz / Low Power Mode is not "slow".
  displaySlack:   1.25,    // budget = max(frameBudgetMs, display frame gap x this)
  calibrateFrames: 30,     // empty rAF frames timed once to find the display's pace
  calibratePercentile: 0.25,
};

/* --- Grain overlay (CSS; the surface switch is done in js/three/grain.js) */
export const grain = {
  // A light section is "under" the grain while it crosses this thin band at the middle of
  // the viewport. Not zero height: engines differ on whether a zero-area overlap counts.
  surfaceRootMargin: '-49.5% 0px -49.5% 0px',
};

/* --- Post-processing (WebGL scenes only) -------------------------------- */
export const post = {
  // The CSS grain already covers the page; this only adds a little inside WebGL scenes.
  grain:       { amount: 0.03, size: 1.6, fps: 24 },
  // Dark surfaces only. Highlights only: a white studio backdrop in the showreel sits
  // around 0.8-0.9 linear, so a lower threshold hazes the whole frame (seen in C1).
  bloom:       { strength: 0.15, radius: 0.4, threshold: 0.94 },
  aberration:  { amount: 0.0025, edgeOnly: true, falloff: 1.8 },    // stronger toward frame edge
  vignette:    { offset: 0.95, darkness: 0.55 },
};

/* --- Surfaces: "light" / "dark" = section background, not site theme ---- */
export const surface = {
  dark:  { bloom: true,  exposure: 1.0,  rimIntensity: 2.2, grainAmount: post.grain.amount },
  light: { bloom: false, exposure: 1.15, rimIntensity: 0.85, grainAmount: 0.03 },   // rim 1.4 read as a paint change on white (design review)
};

/* --- Hero lens ---------------------------------------------------------- */
export const heroLens = {
  radius:         0.22,    // lens radius as a fraction of the shorter viewport side
  feather:        0.35,    // soft edge as a fraction of the radius
  magnify:        1.18,    // centre magnification
  barrel:         0.12,    // barrel distortion strength
  fringe:         0.0035,  // RGB split at the lens edge (UV units); 0.006 tinted faces red (C1)
  followEase:     0.08,    // matches the focus meter's existing easing
  fadeIn:         () => duration.hover(),
  fadeOut:        () => duration.settle(),
  // Tablet self-drift: slow Lissajous path, in viewport fractions.
  drift: { ax: 0.18, ay: 0.12, fx: 0.07, fy: 0.05, centre: [0.5, 0.5] },
  fringeFrom:     0.5,     // fringe starts this far out (fraction of the radius)
  dprMax:         1.25,    // the showreel is 1080p: more pixels than this buy nothing
  dprMaxTouch:    1,       // tablet drift: full-bleed video every frame, so touch stays at 1x
  liveFloor:      0.001,   // below this strength the canvas is hidden and nothing renders
  ease:           easing.out,
};

/* --- Post stack mapping (post.js) --------------------------------------- */
export const postMap = {
  vignetteStart:  0.6,     // vignette begins at vignette.offset x this (0 = centre, 1 = corner)
};

/* --- Works ripple ------------------------------------------------------- */
export const ripple = {
  amplitude:      0.012,   // UV displacement at full energy
  frequency:      18,      // rings across the thumbnail
  speed:          2.4,     // ring travel speed
  velocityGain:   0.9,     // energy = min(cursor speed (card widths/s) x this, velocityMax) / velocityMax
  velocityMax:    2.5,     // full energy is reached at speed x velocityGain = this (higher: needs a faster cursor)
  splitMax:       0.008,   // RGB split (UV units) at full energy
  falloff:        4,       // rings fade with distance from the cursor: exp(-falloff x d)
  rise:           80,      // ms: how fast the ripple answers a moving cursor
  speedSmooth:    60,      // ms: smoothing on the measured cursor speed
  liveFloor:      0.002,   // below this energy the last (flat) frame stays and nothing draws
  dprMax:         2,       // the canvas stands in for the <img>: as sharp as it
  settle:         () => duration.settle(),   // a still cursor: ripple gone within this
};

/* --- Cinema lens model (js/three/lens-model.js) ------------------------ */
// A cine prime built in code. Sizes in the model are millimetres (a real
// 50mm cine prime: 95mm front, ~130mm long, PL mount); `scale` turns them into
// world units. Materials are physically based and lit by a studio
// environment of softboxes and strip lights: product-film reflections, not lamps.
export const lens = {
  scale:       0.01,                         // mm -> world units
  segments:    { high: 128, low: 48 },       // around the barrel
  chamfer:     0.6,                          // mm; every machined edge catches a line of light
  teeth:       { focus: 108, iris: 96 },     // 0.8 module gears, as on real cine lenses
  blades:      9,                            // aperture blades
  engraving:   'LSC CREATIVE',
  engravingSpec: '50 mm   T1.5   CINE PRIME',
  engravingFont: 'CS-Felice-Mono',
  focusScale:  ['\u221e', '20', '10', '7', '5', '4', '3.5', '3', '2.5', '2', '1.7', '1.5'],
  focusMetric: ['\u221e', '6', '3', '2', '1.5', '1.2', '1', '.9', '.8', '.7', '.6', '.5'],
  irisScale:   ['1.5', '2', '2.8', '4', '5.6', '8', '11', '16', '22'],
  texture:     { high: 4096, low: 2048 },    // canvas width for engraved scales
  aperture:    { closed: 0.1, open: 0.6, twistDeg: 18,     // 0..1; 'open' stops short so the nine blades still show
                 holeMin: 3.6, holeMax: 26.5,              // hole radius (mm) at 0 and 1
                 clipR: 29.6,                              // blades are cut off here, inside the housing plates
                 shingleDeg: 3.2 },                        // blade tilt: each overlaps the next
  fontWaitMs:  4000,                         // wait this long for CS-Felice-Mono; if it comes later, re-engrave
  material: {
    anodized: { color: '#17171a', roughness: 0.36, metalness: 0.1, clearcoat: 0.5, clearcoatRoughness: 0.22 },
    grip:     { color: '#141416', roughness: 0.5, metalness: 0.15, clearcoat: 0.2, clearcoatRoughness: 0.45 },
    steel:    { color: '#c4c4c6', roughness: 0.24, metalness: 1.0 },
    interior: { color: '#050505', roughness: 0.95, metalness: 0.0 },
    blades:   { color: '#0b0b0c', roughness: 0.46, metalness: 0.45 },
    paint:    '#E9E5DC',                     // engraved scale fill
    accent:   { roughness: 0.38, metalness: 0.35, clearcoat: 0.6, clearcoatRoughness: 0.2 },  // rust band
    // Coated glass. `high`: real transmission, kept a little short of 1 so the glass has
    // a faint tinted body of its own over the white page; `low` (touch): see-through with reflections.
    glass:    { color: '#adc1ba', roughness: 0.02, ior: 1.52, transmission: 0.9, attenuationColor: '#bcd6cc', attenuationDistance: 0.05,
                iridescence: 1, iridescenceIOR: 1.3, iridescenceThicknessMinimum: 260, iridescenceThicknessMaximum: 460, envMapIntensity: 2.2 },
    flint:    { color: '#7f9690', transmission: 0.8, attenuationColor: '#93aaa3', attenuationDistance: 0.03 },   // the darker cemented element
    glassLow: { color: '#6f8580', roughness: 0.04, opacity: 0.42, iridescence: 1, iridescenceIOR: 1.3, iridescenceThicknessMinimum: 260, iridescenceThicknessMaximum: 460, envMapIntensity: 2.4 },
  },
  // Studio environment (PMREM). Intensities are linear HDR values.
  studio: {
    light: { room: 0.03, top: 4.5, soft: 1.6, strip: 12, under: 3.5, side: 5, kick: 2.4, intensity: 1.0, exposure: 1.1 },
    dark:  { room: 0.02, top: 4.0, soft: 1.3, strip: 11, under: 3.0, side: 4.5, kick: 2.2, intensity: 1.1, exposure: 1.1 },
    blur:  0.03,
  },
  rim:      { color: () => color.rust(), power: 4.0, base: 0.02 },   // hover rim light: fresnel edge + a faint face glow (a part facing the camera has no edge). Power 2.0 painted whole side-on barrels rust (design review)
  // Engraved ring glow (contact mount): emissive strength at full glow, and how far the
  // paint fades toward the rust (1 = the letters are rust light only).
  ringGlow: { color: () => color.rust(), intensity: 2.6, tint: 0.85 },
};

/* --- Process mount (js/three/process-lens.js) --------------------------- */
// Scroll scrubs three stages, synced to timeline nodes 01-03. Offsets in mm
// along the lens axis (+ toward the front).
export const processLens = {
  fov:          24,        // telephoto: a product shot, no wide-angle distortion
  dprPhone:     1.5,       // pixel ratio cap at phone width, mouse or touch (P2; 1 was jagged on 2x screens, design review)
  // Where the band's centre sits in the viewport (fraction of its height) as
  // the explode starts and finishes.
  scrollFrom:   0.86,
  scrollTo:     0.22,
  scrub:        0.1,       // ease toward the scroll target (per 60 Hz frame)
  stageEase:    easing.burn,             // symmetric in-out: a mechanism, not a throw
  nodeOn:       0.5,       // a timeline node lights once its stage is this far through
  // 01 barrel separates
  barrel:       { mount: -55, rear: -25, focus: 15, front: 45 },
  // 02 glass elements fan out: front-vertex positions (mm) once out, plus fan
  // turn (deg, toward the camera) and lift (mm, up)
  glassOut: [
    { z: 262, turn: 52, lift: 10 },  // E1 front meniscus
    { z: 232, turn: 44, lift: 6 },   // E2
    { z: 206, turn: 36, lift: 3 },   // E3a cemented crown
    { z: 188, turn: 30, lift: 1 },   // E3b cemented flint
    { z: -88, turn: -30, lift: 2 },  // E4
    { z: -112, turn: -40, lift: 6 }, // E5
    { z: -140, turn: -50, lift: 10 },// E6 rear
  ],
  // 03 aperture opens: the gap widens, the iris turns to face the camera
  gapExtra:     16,
  irisTurn:     64,        // deg
  irisLift:     4,         // mm
  // Camera framing: assembled 3/4 view -> exploded side view, with a dolly.
  pose: {
    assembled: { yaw: -36, pitch: 15 },
    exploded:  { yaw: -74, pitch: 9 },
  },
  fill:         { height: 0.86, width: 0.9 },   // fraction of the band the lens fills
  // Framing sizes in world units: the lens's half height (front radius plus fan
  // lift), padding, and how much the spread's pitch adds to the height.
  frame:        { radius: 0.5, padW: 0.08, padH: 0.04, pitchSpread: 0.5 },
  fanClear:     1,         // mm: a glass element starts to fan only this far clear of its housing
  sway:         { yawDeg: 2.2, pitchDeg: 1.0, periodS: [15, 11] },   // mouse only, not reduced motion
  hoverPush:    26,        // mm toward the camera
  hoverEase:    () => duration.hover(),
  poseMs:       () => duration.pose(),           // reduced motion: crossfade between still poses
  msaa:         { high: 4, low: 2 },
  settle:       0.0004,    // below this change per frame the scene stops drawing
};

/* --- Contact mount ------------------------------------------------------ */
// The lens assembled on the hairline between the headline and the buttons.
// It turns on a turntable (world vertical) seen from a little above, and the
// whole turntable leans toward the cursor.
export const contactLens = {
  orbit:        () => duration.orbit(),    // ms per full turn
  startYawDeg:  -36,       // first pose: the 3/4 front view Process ends its assembled state on
  pitchDeg:     14,        // camera a little above the turntable
  fov:          24,        // telephoto, as in Process
  // Framing: the camera fits the lens's bounding sphere (mm, about its middle),
  // so no angle of the turn ever clips.
  sphere:       { centre: 55.75, radius: 81 },    // mm along the axis; from lens-model.js dims
  fill:         0.98,      // fraction of the square the sphere fills
  tiltMaxDeg:   15,
  tiltEase:     0.06,      // per 60 Hz frame
  tiltReach:    0.5,       // cursor this far across the viewport (from the lens) = full tilt
  ringGlow:     { idle: 0.0, hover: 1.0, ease: () => duration.hover() },   // 0..1, see lens.ringGlow
  msaa:         { high: 4, low: 2 },
  dprMax:       2,
  settle:       0.0005,    // tilt / glow change below this per frame: nothing to draw
};

/* --- Burn wipe (js/three/burn-wipe.js) --------------------------------- */
// Widths are in "threshold units": 0 at the burn's origin (the centre of the
// clicked thumbnail), 1 at the screen corner farthest from it. Behind the
// burning front comes the edge (hot to rust), then ember, then char, which
// fades to show what is behind the burn. Ahead of the front the page scorches.
export const burnWipe = {
  noiseScale:   4.5,       // noise cells across the screen's short side: size of the burn blotches
  noiseAmp:     0.14,      // how ragged the front is. The band from the front back to
                           // noiseAmp stays opaque: it hides the modal's round clip edge
  edgeWidth:    0.006,     // glowing edge, hot core to rust
  emberWidth:   0.03,      // ember just behind the edge
  char:         0.3,       // char colour = ember x this
  fade:         0.05,      // char fades out over this, past noiseAmp
  glow:         0.006,     // hot glow just ahead of the front
  scorch:       { width: 0.025, alpha: 0.5 },   // browning ahead of the front
  drift:        0.12,      // noise cells per second: the edge creeps, it never flickers
  dprMax:       1.5,       // a soft, glowing edge: more pixels buy nothing (touch: 1)
  modal:        () => duration.wipe(),
  intro:        () => duration.wipeIntro(),
  ease:         easing.burn,
};
