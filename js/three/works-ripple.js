/* ==========================================================================
   LSC Creative: Works ripple (I3)
   --------------------------------------------------------------------------
   Moving the cursor over a Works card ripples its thumbnail like liquid,
   from the cursor outward, with an RGB split along the cursor's path. Both
   scale with cursor speed; a still cursor settles to the plain picture
   within --fx-dur-settle (600ms).

   One canvas for the whole grid. On mouseenter it moves into the card
   (after the <img>, under the overlay, corners and glass panel) and draws
   that card's own thumbnail (same-origin PNG, object-fit: cover as the CSS
   lays it out). css/effects.css gives it the hovered thumbnail's dimming
   and zoom and fades it with js/main.js §8's hover classes (.has-hover,
   .is-hovered), so it leaves with the existing hover-out timing. It never
   takes a click (pointer-events: none): §8's background preview, its
   isolation of the hovered card and click to open are untouched.

   Draws only while there is ripple to show; idle, the last frame is the
   flat picture and nothing renders.
   Off (canvas hidden, today's hover): touch, <= 768px, reduced motion, a
   modal open over the page, or an image that hasn't loaded.
   ========================================================================== */

import { ripple as P, media } from './tokens.js';

// Asked by the loader before three.js is fetched: mouse, wider than a phone, motion allowed.
export function enabled(t) {
  return !t.touch && !t.phone && !t.reduced;
}

const vertexShader = /* glsl */`
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }`;

// Raw texture in, raw out (NoColorSpace, no conversion): a flat frame is the
// <img>'s pixels exactly, so showing the canvas changes nothing.
const fragmentShader = /* glsl */`
  uniform sampler2D uImage;
  uniform vec2 uScale, uOffset;      // card uv -> image uv (object-fit: cover)
  uniform vec2 uAspect;              // (w, h) / min(w, h)
  uniform vec2 uMouse;               // card uv, y up
  uniform vec2 uDir;                 // cursor direction, card uv (unit in aspect space)
  uniform float uTime, uAmp, uSplit, uFreq, uSpeed, uFalloff;
  varying vec2 vUv;

  vec3 tap(vec2 uv) { return texture2D(uImage, uOffset + clamp(uv, 0.0, 1.0) * uScale).rgb; }

  void main() {
    vec2 rel = (vUv - uMouse) * uAspect;
    float d = length(rel);
    vec2 radial = rel / max(d, 1e-4);
    float fall = exp(-d * uFalloff);
    float wave = sin(6.2831853 * (d * uFreq - uTime * uSpeed));
    vec2 uv = vUv + radial / uAspect * wave * fall * uAmp;
    vec2 s = uDir / uAspect * uSplit * fall;
    gl_FragColor = vec4(tap(uv + s).r, tap(uv).g, tap(uv - s).b, 1.0);
  }`;

export async function mount(grid, { THREE, governor }) {
  const cards = [...grid.querySelectorAll('.works-card')];
  if (!cards.length) return;
  const { quality } = governor;

  const canvas = document.createElement('canvas');
  canvas.className = 'fx-canvas fx-ripple-canvas';
  canvas.setAttribute('aria-hidden', 'true');

  const dpr = () => Math.min(quality.dpr, P.dprMax);
  let renderer, material, geometry;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false });
    renderer.setPixelRatio(dpr());
    material = new THREE.ShaderMaterial({
      uniforms: {
        uImage:   { value: null },
        uScale:   { value: new THREE.Vector2(1, 1) },
        uOffset:  { value: new THREE.Vector2(0, 0) },
        uAspect:  { value: new THREE.Vector2(1, 1) },
        uMouse:   { value: new THREE.Vector2(0.5, 0.5) },
        uDir:     { value: new THREE.Vector2(1, 0) },
        uTime:    { value: 0 },
        uAmp:     { value: 0 },
        uSplit:   { value: 0 },
        uFreq:    { value: P.frequency },
        uSpeed:   { value: P.speed },
        uFalloff: { value: P.falloff },
      },
      vertexShader,
      fragmentShader,
      depthTest: false,
    });
    geometry = new THREE.PlaneGeometry(2, 2);
  } catch (err) {
    if (material) material.dispose();
    if (renderer) { renderer.dispose(); renderer.forceContextLoss(); }
    throw err;
  }
  const u = material.uniforms;
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(geometry, material));
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  // One texture per thumbnail, made the first time its card is hovered.
  const textures = new Map();
  function textureFor(img) {
    let t = textures.get(img);
    if (!t) {
      t = new THREE.Texture(img);
      t.colorSpace = THREE.NoColorSpace;     // raw in, raw out (see the shader)
      t.minFilter = THREE.LinearFilter;
      t.magFilter = THREE.LinearFilter;
      t.generateMipmaps = false;
      t.needsUpdate = true;
      textures.set(img, t);
    }
    return t;
  }
  const loaded = (img) => img && img.complete && img.naturalWidth > 0;

  let card = null, img = null;     // the card the canvas is in
  let w = 1, h = 1;                // card size, CSS px
  let live = false, stopped = false;
  let energy = 0, speed = 0;       // 0..1 ripple strength; card widths per second
  let time = 0, dirty = false;
  let flat = true;                 // the canvas holds the plain picture
  let moved = 0, lastX = 0, lastY = 0, hasLast = false;
  const dir = { x: 1, y: 0 };

  function setLive(on) {
    if (on === live) return;
    live = on;
    canvas.classList.toggle('is-live', on);
  }

  // Size the canvas to the card and map it onto the picture as object-fit: cover does.
  // (Resizing clears it: callers redraw, now or via `dirty` on the next frame.)
  function layout() {
    if (!card) return;
    const r = card.getBoundingClientRect();
    w = Math.max(1, Math.round(r.width));
    h = Math.max(1, Math.round(r.height));
    renderer.setSize(w, h, false);
    const min = Math.min(w, h);
    u.uAspect.value.set(w / min, h / min);
    if (loaded(img)) {
      const s = Math.max(w / img.naturalWidth, h / img.naturalHeight);
      const sx = w / (img.naturalWidth * s), sy = h / (img.naturalHeight * s);
      u.uScale.value.set(sx, sy);
      u.uOffset.value.set(0.5 - sx / 2, 0.5 - sy / 2);
    }
    dirty = true;
  }

  function draw() {
    u.uTime.value = time;
    u.uAmp.value = P.amplitude * energy;
    u.uSplit.value = P.splitMax * energy;
    renderer.render(scene, camera);
    dirty = false;
    flat = energy === 0;
  }

  const on = () => document.body.classList.contains('is-mouse')
    && !media.phone.matches && !media.reduced.matches
    && document.body.style.overflow !== 'hidden';     // a modal is open over the page

  // Into the hovered card, drawn with its picture before the browser paints.
  function onEnter(e) {
    const next = e.currentTarget;
    hasLast = false;
    if (next === card) return;
    card = next;
    img = card.querySelector('.works-card-thumb');
    if (img && !loaded(img)) img.addEventListener('load', layout, { once: true });
    if (img) img.after(canvas);
    else card.appendChild(canvas);
    setLive(false);
    if (!loaded(img) || !on()) return;
    u.uImage.value = textureFor(img);
    layout();
    draw();
    setLive(true);
  }

  function onMove(e) {
    if (!card) return;
    const r = card.getBoundingClientRect();
    const x = (e.clientX - r.left) / (r.width || 1);
    const y = 1 - (e.clientY - r.top) / (r.height || 1);
    u.uMouse.value.set(x, y);
    if (hasLast) {
      const dx = (x - lastX) * w, dy = (y - lastY) * h;          // CSS px
      const len = Math.hypot(dx, dy);
      if (len > 0) { dir.x = dx / len; dir.y = dy / len; }
      moved += len / w;                                          // card widths
    }
    lastX = x; lastY = y; hasLast = true;
  }

  function frame(dt) {
    if (stopped) return false;
    if (!card || !loaded(img) || !on()) {
      setLive(false);
      energy = 0; moved = 0;
      return false;
    }
    if (!live) {                                     // (back) on: picture first, then show
      u.uImage.value = textureFor(img);
      layout();
      draw();
      setLive(true);
    }
    const sec = Math.max(dt, 1) / 1000;
    const raw = moved / sec;
    moved = 0;
    speed += (raw - speed) * (1 - Math.exp(-dt / P.speedSmooth));
    const target = Math.min(P.velocityGain * speed, P.velocityMax) / P.velocityMax;
    energy = target > energy
      ? energy + (target - energy) * (1 - Math.exp(-dt / P.rise))
      : Math.max(target, energy - dt / Math.max(1, P.settle()));  // still: flat within settle

    if (energy < P.liveFloor) {
      energy = 0;
      if (!flat || dirty) { time = 0; draw(); return true; }                   // one flat frame
      return false;                                                          // then idle
    }
    time += sec;
    u.uDir.value.set(dir.x, dir.y);
    draw();
    return true;
  }

  // Resizing clears the canvas, and this runs after the tick's frames:
  // redraw now, or the card shows a cleared canvas for a frame.
  function onQuality(q, step) {
    if (step !== 'dpr') return;
    renderer.setPixelRatio(dpr());
    layout();
    if (live) draw();
  }

  function onSleep() { energy = 0; speed = 0; moved = 0; hasLast = false; }

  const onResize = () => layout();
  cards.forEach((c) => {
    c.addEventListener('mouseenter', onEnter);
    c.addEventListener('mousemove', onMove, { passive: true });
  });
  window.addEventListener('resize', onResize);

  function dispose() {
    cards.forEach((c) => {
      c.removeEventListener('mouseenter', onEnter);
      c.removeEventListener('mousemove', onMove);
    });
    window.removeEventListener('resize', onResize);
    textures.forEach((t) => t.dispose());
    textures.clear();
    material.dispose();
    geometry.dispose();
    renderer.dispose();
    canvas.remove();
  }

  let unregister = null;
  function stop(failed) {
    if (stopped) return;
    stopped = true;
    if (unregister) unregister();
    if (failed) grid.classList.add('fx-failed');
    dispose();
  }

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    console.info('[fx] works ripple off: WebGL context lost');
    stop(true);
  });

  unregister = governor.register({ el: grid, frame, onQuality, onSleep, dispose, maxDpr: P.dprMax });
}
