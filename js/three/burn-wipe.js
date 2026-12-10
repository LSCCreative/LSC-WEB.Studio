/* ==========================================================================
   LSC Creative: burn wipe (video modal, preloader exit)
   --------------------------------------------------------------------------
   Opening a film burns the page through like a projector reel, from the
   clicked thumbnail outward, and the modal is behind the burn. Closing plays
   it in reverse, back into the thumbnail.
   The preloader leaves the same way (I2): its final "C" burns outward and
   the page is behind the burn. Same shader; the preloader is clipped to the
   screen minus a growing circle (an even-odd clip-path), instead of the
   modal's growing circle. clip-path also clips clicks, so the hero is
   clickable as soon as it shows.

   How it is painted (the page itself can't be drawn into WebGL):
   - The modal overlay is clipped to a circle that grows from the thumbnail's
     centre (clip-path, set here, removed when the wipe ends).
   - One full-screen canvas above the modal paints the burning front: a noise
     threshold, so the front is ragged. Behind the front: the hot edge, ember,
     then char that fades to show the modal; ahead of it the page scorches.
     The band from the front back to `noiseAmp` is always opaque, and the
     clip circle never reaches past it, so the clip's round edge is never seen.

   One shader on a raw WebGL context: no three.js, so a visitor who only
   opens films never downloads it.

   Only what is painted changes. js/main.js (section 6) still owns the
   modal's classes, content and focus; this file adds, while it runs:
     .fx-wipe       on the overlay: held fully opaque, no CSS transition
     clip-path      on the overlay (inline)
   Rapid open/close turns the wipe around where it is.

   Not used (the modal opens and closes as it always has) without WebGL,
   with ?fx=off, under reduced motion (css/effects.css makes the modal a
   300ms fade instead), or before this file has loaded. If the context is
   lost, a running wipe jumps to its end state and the wipe is off.

   create() returns { open(overlay, fromEl), close(overlay, fromEl),
   burnAway(el, fromEl, onBurnt), abort(), broken } or null when WebGL is
   unavailable. js/three/loader.js calls it.
   burnAway() burns `el` (the preloader) away from fromEl's centre in
   --fx-dur-wipe-intro, then calls onBurnt(), which must hide `el` at once
   (no fade): the hole is removed right after it. An abort calls it too.
   Returns false, and does nothing, when it can't run; if it throws, it has
   undone itself first (onBurnt not called), so the caller uses its own exit.
   abort() ends a running wipe at once in its end state (no-op when idle).
   While a burn-away runs, open() and close() return false.
   ========================================================================== */

import { burnWipe as B, color, bezier, tier } from './tokens.js';

const VERT = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`;

const FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec2  uOrigin;     // device px, y up
uniform float uD;          // device px from the origin to the farthest corner
uniform float uShort;      // device px, the screen's short side
uniform float uT;          // threshold: everything with v < uT is burnt
uniform float uTime;       // noise drift
uniform float uScale, uAmp, uEdge, uEmberW, uFade, uGlow, uScorchW, uScorchA, uChar;
uniform vec3  uHot, uRust, uEmber;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {                 // 0..1
  float s = 0.0, a = 0.5, w = 0.0;
  for (int i = 0; i < 4; i++) {
    s += a * noise(p); w += a;
    p = p * 2.03 + vec2(17.1, 9.2);
    a *= 0.5;
  }
  return s / w;
}

void main() {
  vec2 px = gl_FragCoord.xy;
  float rn = length(px - uOrigin) / uD;                    // 0 at the origin, 1 at the far corner
  float n = fbm(px / uShort * uScale + vec2(0.0, uTime));
  float s = uT - (rn + (n - 0.5) * uAmp);                  // > 0: burnt, and for how long

  vec3 charC = uEmber * uChar;
  vec3 c = mix(uHot, uRust, smoothstep(0.0, uEdge, s));
  c = mix(c, uEmber, smoothstep(uEdge, uEdge + uEmberW, s));
  c = mix(c, charC, smoothstep(uEdge + uEmberW, uAmp, s));
  float a = 1.0 - smoothstep(uAmp, uAmp + uFade, s);        // opaque up to uAmp: covers the clip edge

  if (s < 0.0) {                                           // not burnt yet: glow, then scorch
    float g = exp(s / uGlow);
    float sc = uScorchA * exp(s / uScorchW);
    a = g + sc * (1.0 - g);
    c = (uHot * g + uEmber * sc * (1.0 - g)) / max(a, 1e-4);
  }
  gl_FragColor = vec4(c * a, a);                           // premultiplied
}
`;

function rgb(hex) {
  let h = String(hex).trim().replace('#', '');
  if (h.length === 3) h = h.replace(/./g, (x) => x + x);
  const v = parseInt(h, 16);
  return [(v >> 16 & 255) / 255, (v >> 8 & 255) / 255, (v & 255) / 255];
}

function compile(gl) {
  const shader = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader');
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, shader(gl.VERTEX_SHADER, VERT));
  gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'link');
  return prog;
}

export function create() {
  const canvas = document.createElement('canvas');
  canvas.className = 'fx-wipe-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  canvas.hidden = true;

  const gl = canvas.getContext('webgl', {
    alpha: true, premultipliedAlpha: true, antialias: false,
    depth: false, stencil: false, preserveDrawingBuffer: false,
  });
  if (!gl) return null;
  const prog = compile(gl);
  gl.useProgram(prog);

  // One triangle that covers the screen.
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const aPos = gl.getAttribLocation(prog, 'aPos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  const u = {};
  ['uOrigin', 'uD', 'uShort', 'uT', 'uTime', 'uScale', 'uAmp', 'uEdge', 'uEmberW', 'uFade',
   'uGlow', 'uScorchW', 'uScorchA', 'uChar', 'uHot', 'uRust', 'uEmber']
    .forEach((name) => { u[name] = gl.getUniformLocation(prog, name); });

  // Fixed for the session (colours come from css/effects.css once).
  gl.uniform1f(u.uScale, B.noiseScale);
  gl.uniform1f(u.uAmp, B.noiseAmp);
  gl.uniform1f(u.uEdge, B.edgeWidth);
  gl.uniform1f(u.uEmberW, B.emberWidth);
  gl.uniform1f(u.uFade, B.fade);
  gl.uniform1f(u.uGlow, B.glow);
  gl.uniform1f(u.uScorchW, B.scorch.width);
  gl.uniform1f(u.uScorchA, B.scorch.alpha);
  gl.uniform1f(u.uChar, B.char);
  gl.uniform3fv(u.uHot, rgb(color.rustHot()));
  gl.uniform3fv(u.uRust, rgb(color.rust()));
  gl.uniform3fv(u.uEmber, rgb(color.ember()));
  gl.clearColor(0, 0, 0, 0);

  document.body.appendChild(canvas);

  // Threshold travel: from nothing burnt (glow and scorch faded out too) to
  // everything burnt with the char faded, at the farthest corner (v <= 1 + amp/2).
  const A = B.noiseAmp;
  const tFrom = -A / 2 - 3 * B.scorch.width;
  const tTo = 1 + A / 2 + A + B.fade;
  const ease = bezier(B.ease);

  let p = 0;               // 0 = page, 1 = modal fully shown
  let dir = 0;             // +1 opening, -1 closing, 0 idle
  let dur = B.modal();
  let raf = 0;
  let last = 0;
  let overlay = null;
  let away = false;        // the running wipe is a burn-away (hole, not window)
  let onBurnt = null;
  let ox = 0, oy = 0;      // origin, CSS px in the viewport
  const ctl = { open, close, burnAway, abort, broken: false };

  canvas.addEventListener('webglcontextlost', () => {
    ctl.broken = true;
    abort();
  });

  function originFrom(el) {
    const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (r && r.width && r.height) { ox = r.left + r.width / 2; oy = r.top + r.height / 2; }
    else { ox = innerWidth / 2; oy = innerHeight / 2; }
  }

  function draw(now) {
    const w = canvas.clientWidth || innerWidth;
    const h = canvas.clientHeight || innerHeight;
    const low = tier().touch || document.documentElement.classList.contains('fx-quality-low');
    const dpr = Math.min(window.devicePixelRatio || 1, low ? 1 : B.dprMax);
    const cw = Math.max(1, Math.round(w * dpr));
    const ch = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }

    const D = Math.max(Math.hypot(ox, oy), Math.hypot(w - ox, oy),
                       Math.hypot(ox, h - oy), Math.hypot(w - ox, h - oy));
    const t = tFrom + (tTo - tFrom) * ease(p);

    // Inside the circle everything is surely burnt: the modal shows there,
    // or (burn-away) the preloader is gone there.
    const r = Math.max(0, (t - A / 2) * D);
    const at = `${ox.toFixed(1)}px ${oy.toFixed(1)}px`;
    if (away) {
      // The screen's rectangle, then the circle: even-odd leaves the circle out.
      const R = r.toFixed(1), x = (ox - r).toFixed(1), y = oy.toFixed(1), d = (2 * r).toFixed(1);
      const hole = `path(evenodd, "M0 0H${w}V${h}H0Z M${x} ${y}a${R} ${R} 0 1 0 ${d} 0a${R} ${R} 0 1 0 -${d} 0Z")`;
      overlay.style.clipPath = hole;
      overlay.style.webkitClipPath = hole;
    } else {
      const clip = `circle(${r.toFixed(1)}px at ${at})`;
      overlay.style.clipPath = clip;
      overlay.style.webkitClipPath = clip;
    }

    gl.viewport(0, 0, cw, ch);
    gl.uniform2f(u.uOrigin, ox * dpr, (h - oy) * dpr);
    gl.uniform1f(u.uD, D * dpr);
    gl.uniform1f(u.uShort, Math.min(cw, ch));
    gl.uniform1f(u.uT, t);
    gl.uniform1f(u.uTime, (now / 1000) * B.drift);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function tick(now) {
    raf = 0;
    try {
      const dt = last ? Math.min(now - last, 100) : 0;
      last = now;
      p = Math.min(1, Math.max(0, p + dir * dt / dur));
      draw(now);
      if ((dir > 0 && p >= 1) || (dir < 0 && p <= 0)) finish();
      else raf = requestAnimationFrame(tick);
    } catch (err) {
      // Outside loader.js's try/catch: clean up here, then the plain modal from now on.
      ctl.broken = true;
      finish();
      console.warn('[fx] burn wipe failed:', err);
    }
  }

  // A running wipe jumps to where it was going and stops.
  function abort() {
    if (!dir) return;
    p = dir > 0 ? 1 : 0;
    finish();
  }

  // The wipe is over: the overlay goes back to main.css alone.
  function finish() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    last = 0;
    canvas.hidden = true;
    canvas.classList.remove('fx-wipe-intro');
    if (overlay && away) {
      // Burnt through: the caller hides the preloader before the hole goes.
      const done = onBurnt;
      onBurnt = null;
      try { if (done) done(); } catch (err) { console.warn('[fx] preloader exit:', err); }
      overlay.style.clipPath = '';
      overlay.style.webkitClipPath = '';
      overlay = null;
    } else if (overlay) {
      const closing = dir < 0;
      // Closed: snap to the hidden state with no CSS fade (it is clipped to nothing already).
      if (closing) overlay.classList.add('fx-wipe-snap');
      overlay.classList.remove('fx-wipe');
      overlay.style.clipPath = '';
      overlay.style.webkitClipPath = '';
      if (closing) {
        void overlay.offsetWidth;            // apply the snap before transitions return
        overlay.classList.remove('fx-wipe-snap');
      }
    }
    dir = 0;
    away = false;
  }

  function start(el, d) {
    overlay = el;
    dir = d;
    dur = away ? B.intro() : B.modal();
    if (away) canvas.classList.add('fx-wipe-intro');
    else overlay.classList.add('fx-wipe');
    canvas.hidden = false;
    draw(performance.now());                // this frame, before the modal paints
    if (!raf) { last = 0; raf = requestAnimationFrame(tick); }
  }

  // Call before the overlay gets .is-active. Returns false if it can't run.
  function open(el, fromEl) {
    if (ctl.broken || !el || away) return false;
    if (!dir) {                              // idle: start from nothing burnt
      p = 0;                                 // (mid-close keeps p and turns around)
      originFrom(fromEl);
    }
    start(el, +1);
    return true;
  }

  // Call before the overlay loses .is-active.
  function close(el, fromEl) {
    if (ctl.broken || !el || away) return false;
    if (!dir) {                              // a modal that is fully open
      p = 1;
      originFrom(fromEl);
    }
    start(el, -1);
    return true;
  }

  // Once, for the preloader; only when no modal wipe is running.
  function burnAway(el, fromEl, done) {
    if (ctl.broken || !el || dir) return false;
    away = true;
    onBurnt = done || null;
    p = 0;
    originFrom(fromEl);
    try {
      start(el, +1);
    } catch (err) {
      onBurnt = null;                        // undo without hiding `el`: the caller's exit runs
      away = !!dir;                          // finish() clears the hole only for a burn-away
      if (dir) abort();
      else { el.style.clipPath = ''; el.style.webkitClipPath = ''; }
      throw err;
    }
    return true;
  }

  return ctl;
}
