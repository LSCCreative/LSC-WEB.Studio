/* ==========================================================================
   LSC Creative: three.js loader
   --------------------------------------------------------------------------
   1. Checks for WebGL once. Without it (or when three.js fails to load) it
      adds `no-webgl` to <html> and does nothing else: the site stays as it is.
   2. three.js itself is never fetched up front. It is imported (through the
      import map in index.html) the first time a scene element comes within
      ~1 viewport, or when code asks for it with window.lscFx.load().
   3. Scenes are declared in the markup: <div data-fx-scene="process-lens">
      loads js/three/process-lens.js (small; no three.js in it at the top
      level) and, if its optional `enabled(tier)` says yes, three.js, then
      calls its
        mount(el, { THREE, governor, tier })
      So a scene that is off for this device (the hero lens on a phone) never
      costs the three.js download. If it says no, it is asked again whenever
      the phone width, reduced-motion setting or mouse/touch input changes (a
      tablet turned from portrait to landscape, a trackpad attached). Scenes start only after the page's `load`
      event: an effect never competes with the page itself. A scene that
      throws is skipped; its element gets `fx-failed` and stays plain HTML.
   4. Adds `fx-js` to <html> as soon as it runs, WebGL or not. Lens bands
      only take up room with it: a browser that never runs this module
      (no module support) keeps today's layout.

   QA switch: add ?fx=off to the URL to behave as if WebGL were missing.

   window.lscFx (for classic scripts such as js/main.js):
     webgl            true / false; turns false if three.js fails to load
     load()           Promise of the THREE namespace, or of null when WebGL
                      or three.js is unavailable. Never rejects.
     governor.state() read-only view of the render governor
     wipe             the burn wipe (js/three/burn-wipe.js), for the video
                      modal and the preloader's exit:
       warm()             fetch it now (a thumbnail is hovered, focused or
                          pressed), so it is ready by the click
       open(overlay, from)  call just before the overlay gets .is-active
       close(overlay, from) call just before it loses .is-active
                          Both are synchronous and never throw. When the wipe
                          can't run (no WebGL, reduced motion, not loaded yet,
                          failed) they do nothing and the modal behaves as
                          before; the first one also starts the fetch.
       burnAway(el, from, onBurnt)  the preloader burns away from `from`;
                          onBurnt() must hide it at once. Returns true if
                          the burn started, false (and does nothing) if not:
                          the caller runs its own exit. Never throws, never
                          waits: if the module isn't here yet, it's false.
                          The module is fetched after `load` while a
                          preloader is on the page.
       abort()            end a running wipe now, in its end state. Never
                          throws.
   ========================================================================== */

import { governor as G, tier, media } from './tokens.js';

const root = document.documentElement;
root.classList.add('fx-js');   // the loader ran: lens bands may show (css/effects.css)

function hasWebGL() {
  if (new URLSearchParams(location.search).get('fx') === 'off') return false;
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return false;
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();        // only a probe: give the context back
    return true;
  } catch (_) {
    return false;
  }
}

const webgl = hasWebGL();
let threePromise = null;
let governorPromise = null;

// window.lscFx. `webgl` turns false if three.js later fails to load, so it
// always agrees with the `no-webgl` class.
const api = {
  webgl,
  load,
  governor: { state: () => loadGovernor().then((g) => g.state()) },
  wipe: createWipeApi(),
};
window.lscFx = api;

// The burn wipe is small and needs no three.js, so it is fetched on intent
// (a thumbnail hovered or pressed), not with the scenes. Never delays a modal:
// if it isn't ready at the click, that open is the plain one.
function createWipeApi() {
  let ctl = null;
  let pending = null;
  const usable = () => api.webgl && !media.reduced.matches;
  function warm() {
    if (pending || !usable()) return;
    pending = import('./burn-wipe.js')
      .then((m) => { ctl = m.create(); })
      .catch((err) => console.warn('[fx] burn wipe not started:', err));
  }
  function run(method, overlay, from) {
    if (!ctl) { warm(); return; }
    // Can't run any more (three.js failed, reduced motion switched on, context
    // lost): a wipe still running ends now, so this open or close is the plain one.
    if (ctl.broken || !usable()) { ctl.abort(); return; }
    try { ctl[method](overlay, from); } catch (err) {
      ctl.broken = true;                         // from now on the plain modal
      try { ctl.abort(); } catch (_) { /* clean up below */ }
      overlay.classList.remove('fx-wipe');
      overlay.style.clipPath = '';
      overlay.style.webkitClipPath = '';
      console.warn('[fx] burn wipe failed:', err);
    }
  }
  function burnAway(el, from, onBurnt) {
    if (!ctl || ctl.broken || !usable()) return false;
    try {
      return ctl.burnAway(el, from, onBurnt) === true;
    } catch (err) {
      ctl.broken = true;                 // burn-wipe.js has undone the burn itself
      el.style.clipPath = '';
      el.style.webkitClipPath = '';
      console.warn('[fx] burn wipe failed:', err);
      return false;
    }
  }
  // Ends a running wipe now, in its end state (a burn-away calls its onBurnt).
  function abort() {
    try { if (ctl) ctl.abort(); } catch (err) { console.warn('[fx] burn wipe failed:', err); }
  }
  return {
    warm,
    burnAway,
    abort,
    open: (overlay, from) => run('open', overlay, from),
    close: (overlay, from) => run('close', overlay, from),
  };
}

function disable(reason) {
  api.webgl = false;
  root.classList.add('no-webgl');
  if (reason) console.info('[fx] effects off:', reason);
}

function load() {
  if (!api.webgl) return threePromise || Promise.resolve(null);
  if (!threePromise) {
    threePromise = import('three').catch((err) => {
      disable('three.js did not load (' + (err && err.message) + ')');
      return null;
    });
  }
  return threePromise;
}

const pageLoaded = document.readyState === 'complete'
  ? Promise.resolve()
  : new Promise((resolve) => window.addEventListener('load', resolve, { once: true }));

function loadGovernor() {
  if (!governorPromise) governorPromise = import('./governor.js');
  return governorPromise;
}

// Scenes mount when they come near the viewport, not before.
let lazy = null;
function watch(el) {
  if (!lazy) {
    lazy = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        lazy.unobserve(e.target);
        mountScene(e.target);
      }
    }, { rootMargin: G.lazyRootMargin });
  }
  lazy.observe(el);
}

// A scene that was off for this device is asked again when the device
// changes (width, reduced motion, or touch <-> mouse on a hybrid), once it is
// near the viewport again (three.js is not fetched early).
function askAgainOnChange(el) {
  const queries = [media.phone, media.reduced, media.mouse];
  const retry = () => {
    queries.forEach((q) => q.removeEventListener('change', retry));
    watch(el);
  };
  queries.forEach((q) => q.addEventListener('change', retry));
}

const mounting = new WeakSet();

async function mountScene(el) {
  if (mounting.has(el)) return;                     // one mount per element
  mounting.add(el);
  const name = el.dataset.fxScene;
  if (!/^[a-z][a-z0-9-]*$/.test(name || '')) {
    console.warn('[fx] bad scene name:', name);
    return;
  }
  await pageLoaded;
  try {
    const mod = await import(`./${name}.js`);
    const t = tier();
    if (mod.enabled && !mod.enabled(t)) {          // off on this device: no three.js
      mounting.delete(el);                         // free to try again later
      askAgainOnChange(el);
      return;
    }
    const THREE = await load();
    if (!THREE) return;
    const governor = await loadGovernor();
    await mod.mount(el, { THREE, governor, tier: t });
    el.classList.add('fx-mounted');
  } catch (err) {
    el.classList.add('fx-failed');       // hides any canvas it made (css/effects.css)
    console.warn(`[fx] scene "${name}" not started:`, err);
  }
}

if (!webgl) {
  disable('no WebGL');
} else {
  document.querySelectorAll('[data-fx-scene]').forEach(watch);
  // The preloader exits through the burn (js/main.js §0). Fetched after
  // `load` so it never competes with the page; if it isn't ready in time,
  // the preloader fades out as before.
  if (document.getElementById('cinematicLoader')) pageLoaded.then(() => api.wipe.warm());
}
