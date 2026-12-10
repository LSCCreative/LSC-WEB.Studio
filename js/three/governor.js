/* ==========================================================================
   LSC Creative: render governor
   --------------------------------------------------------------------------
   One requestAnimationFrame loop for every WebGL scene on the page.

   - Pauses: a scene renders only while its element is on screen
     (IntersectionObserver), and nothing renders in a hidden tab
     (visibilitychange). With no scene awake the loop stops entirely.
   - Quality: keeps a rolling average of frame time. Over budget, it steps
     quality down in the order of governor.steps (pixel ratio, then bloom,
     then the hero lens) and never steps back up in a session. Scenes read
     the current quality and are told about each step. The first step also
     puts `fx-quality-low` on <html> (the CSS grain stops animating).
   - Budget: the frame gap counts GPU time too, which timing JS alone would
     miss, but it can never beat the display. So the display's own frame gap
     is measured once (an empty rAF run when this module loads, before any
     scene is on screen), and the budget is the larger of frameBudgetMs and
     that gap times displaySlack. A 30 Hz screen or Low Power Mode is then
     judged against ~42 ms, not 22. Gaps longer than maxFrameGapMs count as
     that long (a hidden tab restarts the samples instead), so a device that
     really draws at 3 fps still steps down. Only frames in which some scene
     drew are judged: an idle scene (the hero lens with no cursor) never
     takes the blame for page jank at load or while scrolling.
   - Focus: browsers may slow a window that is not focused (to 30 Hz or
     less), which says nothing about the device. Frames are judged only while
     the page has focus, and the samples restart when focus comes or goes,
     so a visit never loses quality for a pace it had in the background.
   - Pixel ratio steps start from the highest `maxDpr` among the registered
     scenes, so the first step always changes something on screen.

   No three.js import: the governor only schedules frames.

   Scene contract (what a scene module passes to register()):
     {
       el,                 // element whose visibility gates rendering
       frame(dt, t),       // draw one frame; dt and t in ms. Return false when
                           // nothing was drawn (idle), so the frame is not judged
       maxDpr,             // optional: the highest pixel ratio this scene ever uses,
                           // or a function returning it now (null: no cap)
       onQuality(q, step), // optional: quality changed (step = 'dpr' | 'bloom' | 'heroLens')
       onWake(), onSleep() // optional: became visible / hidden
       dispose()           // optional: free GPU resources (called if the scene fails)
     }
   Put the scene's canvas in `el` with class `fx-canvas`. A scene that throws
   in frame() is dropped: `el` gets `fx-failed`, which hides its .fx-canvas
   (css/effects.css), so the plain HTML or its fallback still shows.
   register() returns an unregister function.
   ========================================================================== */

import { governor as G, render as R, tier } from './tokens.js';

const t0 = tier();
const cap = t0.touch ? R.dprCapTouch : R.dprCapDesktop;

// Current quality, shared by every scene. Read it; never write it from a scene.
export const quality = {
  dpr: Math.min(window.devicePixelRatio || 1, cap),
  bloom: !t0.touch,                       // touch never gets bloom
  heroLens: true,
};

const scenes = new Set();
let raf = 0;
let last = 0;
let samples = [];
let lastStepAt = 0;
let stepIndex = 0;
const listeners = new Set();

const io = new IntersectionObserver((entries) => {
  for (const e of entries) {
    for (const s of scenes) {
      if (s.el !== e.target) continue;
      const was = s.awake;
      s.awake = e.isIntersecting;
      if (s.awake && !was) s.onWake && s.onWake();
      if (!s.awake && was) s.onSleep && s.onSleep();
    }
  }
  sync();
}, { rootMargin: G.pauseRootMargin });

function anyAwake() {
  for (const s of scenes) if (s.awake) return true;
  return false;
}

// Start or stop the loop to match: a visible tab and at least one scene on screen.
function sync() {
  const run = !document.hidden && anyAwake();
  if (run && !raf) {
    last = 0;
    samples = [];                         // a fresh start is not judged on old frames
    raf = requestAnimationFrame(tick);
  } else if (!run && raf) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
}

function tick(now) {
  raf = requestAnimationFrame(tick);
  const dt = last ? now - last : 0;
  last = now;

  let drew = false;
  for (const s of scenes) {
    if (!s.awake) continue;
    try {
      if (s.frame(dt, now) !== false) drew = true;
    } catch (err) {
      // A broken scene is dropped, never allowed to stop the others.
      console.warn('[fx] scene stopped:', err);
      fail(s);
    }
  }

  // A long gap counts as maxFrameGapMs, not as nothing: a really slow device
  // must still step down. Hidden tabs never get here (sync() restarts).
  if (drew && dt > 0 && document.hasFocus()) judge(Math.min(dt, G.maxFrameGapMs), now);
}

// The highest pixel ratio any registered scene can use (Infinity if one has no cap).
function dprCeiling() {
  let c = 0;
  for (const s of scenes) {
    const m = typeof s.maxDpr === 'function' ? s.maxDpr() : s.maxDpr;
    c = Math.max(c, m == null ? Infinity : m);
  }
  return c || Infinity;
}

// The display's own frame gap, measured once with an empty rAF run.
// Until it is known, assume 60 Hz.
let displayMs = 1000 / 60;
function calibrate() {
  const gaps = [];
  let prev = 0;
  const step = (now) => {
    if (document.hidden) {                 // a hidden tab says nothing about the display
      document.addEventListener('visibilitychange', calibrate, { once: true });
      return;
    }
    if (prev) {
      const gap = now - prev;
      if (gap < G.maxFrameGapMs) gaps.push(gap);
    }
    prev = now;
    if (gaps.length < G.calibrateFrames) {
      requestAnimationFrame(step);
      return;
    }
    gaps.sort((a, b) => a - b);
    // A low percentile: the display's pace, not the odd slow frame.
    displayMs = gaps[Math.floor(gaps.length * G.calibratePercentile)];
  };
  requestAnimationFrame(step);
}
calibrate();

function budget() {
  return Math.max(G.frameBudgetMs, displayMs * G.displaySlack);
}

function judge(dt, now) {
  samples.push(dt);
  if (samples.length > G.sampleFrames) samples.shift();
  const total = samples.reduce((a, b) => a + b, 0);
  // Judge once the window is full, by frames on a fast device or by time on a
  // slow one (60 frames at 3 fps would be 20 s between steps).
  const full = samples.length >= G.sampleFrames
    || (samples.length >= G.minSamples && total >= G.sampleWindowMs);
  if (!full) return;
  if (now - lastStepAt < G.cooldownMs) return;
  const avg = total / samples.length;
  if (avg > budget()) stepDown(now);
}

// Drop a scene that threw: hide its canvas, free what it can, keep the rest running.
function fail(s) {
  unregister(s);
  s.el.classList.add('fx-failed');
  try {
    s.dispose && s.dispose();
  } catch (_) { /* already failing; nothing more to do */ }
}

// Apply the next quality step. Returns the step name, or null when none is left.
function stepDown(now = performance.now()) {
  while (stepIndex < G.steps.length) {
    const step = G.steps[stepIndex];
    let changed = false;
    if (step === 'dpr') {
      // Step from what the scenes actually use, not from a ratio none of them reaches.
      const from = Math.min(quality.dpr, dprCeiling());
      const next = Math.max(R.dprFloor, +(from - G.dprStep).toFixed(2));
      changed = next < from;
      quality.dpr = changed ? next : from;           // from <= quality.dpr, so never a step up
      if (quality.dpr <= R.dprFloor) stepIndex++;   // pixel ratio steps until the floor
    } else {
      if (quality[step]) { quality[step] = false; changed = true; }
      stepIndex++;
    }
    if (changed) {
      lastStepAt = now;
      samples = [];
      document.documentElement.classList.add('fx-quality-low');
      for (const s of scenes) s.onQuality && s.onQuality(quality, step);
      for (const fn of listeners) fn(quality, step);
      return step;
    }
  }
  return null;
}

function sharing(el) {
  for (const s of scenes) if (s.el === el) return s;
  return null;
}

function unregister(s) {
  if (!scenes.delete(s)) return;
  if (!sharing(s.el)) io.unobserve(s.el);   // another scene may still watch this element
  sync();
}

export function register(scene) {
  const s = Object.assign({ awake: false }, scene);
  // observe() on an element already watched sends no new entry, so a second
  // scene on the same element starts from the first one's state.
  const other = sharing(s.el);
  scenes.add(s);
  if (other) {
    s.awake = other.awake;
    if (s.awake && s.onWake) s.onWake();
    sync();
  } else {
    io.observe(s.el);
  }
  return () => unregister(s);
}

// For code outside a scene (e.g. the burn wipe) that wants to hear about steps.
export function onQuality(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

document.addEventListener('visibilitychange', sync);

// Focus changes the pace the browser gives the page: judge the new pace on its own.
function restartSamples() { samples = []; last = 0; }
window.addEventListener('focus', restartSamples);
window.addEventListener('blur', restartSamples);

// Read-only view for checking in DevTools: window.lscFx.governor.state()
export function state() {
  return {
    running: !!raf,
    scenes: [...scenes].map((s) => ({ el: s.el, awake: s.awake })),
    quality: { ...quality },
    avgFrameMs: samples.length ? samples.reduce((a, b) => a + b, 0) / samples.length : null,
    displayMs,
    budgetMs: budget(),
    nextStep: G.steps[stepIndex] || null,
  };
}
