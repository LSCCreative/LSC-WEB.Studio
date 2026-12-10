/* ==========================================================================
   LSC Creative: film grain surface switch
   --------------------------------------------------------------------------
   The grain itself is CSS (.film-grain in css/effects.css) and works without
   this script, at the dark-surface strength. This script only tells the fixed
   overlay which kind of section is under the middle of the viewport, by
   copying data-fx-surface="light" onto it while a light section is there.
   Not WebGL: runs whether or not three.js ever loads.
   ========================================================================== */

import { grain as T } from './tokens.js';

const overlay = document.querySelector('.film-grain');
const light = document.querySelectorAll('[data-fx-surface="light"]');

if (overlay && light.length) {
  const under = new Set();
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) under.add(e.target);
      else under.delete(e.target);
    }
    if (under.size) overlay.dataset.fxSurface = 'light';
    else delete overlay.dataset.fxSurface;
  }, { rootMargin: T.surfaceRootMargin });
  light.forEach((el) => io.observe(el));
}
