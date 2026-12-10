/* ==========================================================================
   LSC Creative: hero lens (C1)
   --------------------------------------------------------------------------
   The showreel (#heroVideo) is drawn as a VideoTexture on a full-bleed plane
   in a canvas laid over the <video> inside .hero-video-mask, under the
   title. A lens shader (magnify, barrel, RGB fringe at the rim, feathered
   edge) sits on the focus meter's eased point (window.lscFocus).

   The <video> stays the source and the fallback. The canvas is shown only
   while the lens has some strength: at zero it is hidden and nothing renders,
   so the page is today's page (the post stack is scaled by the same
   strength, so there is no jump when it hides).

   Modes, decided every frame from the body classes and media queries:
     cursor  (is-mouse, > 768px)  fades in while the cursor is over the hero,
                                  eases to zero when it leaves
     drift   (is-touch, > 768px)  always on, slow Lissajous path
     off     (<= 768px, reduced motion, or the governor dropped heroLens)
   Video not playable yet / failed: canvas hidden, poster or video shows.
   A modal open over the page (main.js sets body overflow hidden) counts as
   the cursor leaving: nothing renders under an opaque panel.
   Nothing is measured per frame: rects and durations are cached on resize,
   scroll and a reduced-motion change, so a frame never forces a layout.
   Cross-origin video that taints WebGL (Safari native HLS without CORS):
   the scene stops before uploading anything and the plain video stays.
   ========================================================================== */

import { heroLens as H, bezier, media } from './tokens.js';

// Asked by the loader before three.js is fetched: off on phones and under reduced motion.
export function enabled(t) {
  return !t.phone && !t.reduced;
}

const vertexShader = /* glsl */`
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }`;

const fragmentShader = /* glsl */`
  uniform sampler2D uVideo;
  uniform vec2 uScale, uOffset;      // screen uv -> video uv (object-fit: cover, as the CSS lays it out)
  uniform vec2 uCenter;              // lens centre, screen uv
  uniform vec2 uAspect;              // (w, h) / min(w, h)
  uniform float uRadius, uFeather, uMagnify, uBarrel, uFringe, uFringeFrom, uStrength;
  varying vec2 vUv;

  // The texture is uploaded raw (NoColorSpace): decode sRGB here, so the
  // post stack works in linear light whatever three.js does with video.
  vec3 toLinear(vec3 c) {
    return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
  }
  vec3 tap(vec2 uv) { return toLinear(texture2D(uVideo, uOffset + uv * uScale).rgb); }

  void main() {
    vec2 rel = vUv - uCenter;
    float r = length(rel * uAspect);
    float rn = clamp(r / uRadius, 0.0, 1.0);
    float m = (1.0 - smoothstep(1.0 - uFeather, 1.0, rn)) * uStrength;

    // Magnify in the middle, less toward the rim (barrel), back to 1 outside.
    float k = mix(1.0, (1.0 + uBarrel * rn * rn) / uMagnify, m);
    vec2 uv = uCenter + rel * k;

    // RGB fringe, radial, only toward the rim.
    vec2 dir = rel / max(length(rel), 1e-4);
    float f = uFringe * smoothstep(uFringeFrom, 1.0, rn) * m;
    gl_FragColor = vec4(
      tap(uv + dir * f).r,
      tap(uv).g,
      tap(uv - dir * f).b,
      1.0
    );
  }`;

export async function mount(el, { THREE, governor }) {
  const video = el.querySelector('video');
  if (!video) return;
  const section = el.closest('section') || el;     // the mask is fixed; the section scrolls
  const { createPost } = await import('./post.js');
  const { quality } = governor;
  const ease = bezier(H.ease);

  const canvas = document.createElement('canvas');
  canvas.className = 'fx-canvas fx-hero-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  el.appendChild(canvas);                            // after the video: paints above it

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false });
  const dprCap = () => (document.body.classList.contains('is-touch') ? H.dprMaxTouch : H.dprMax);
  const dpr = () => Math.min(quality.dpr, dprCap());
  renderer.setPixelRatio(dpr());

  const texture = new THREE.VideoTexture(video);
  texture.colorSpace = THREE.NoColorSpace;          // decoded in the shader (see toLinear)
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;

  const uniforms = {
    uVideo:      { value: texture },
    uScale:      { value: new THREE.Vector2(1, 1) },
    uOffset:     { value: new THREE.Vector2(0, 0) },
    uCenter:     { value: new THREE.Vector2(0.5, 0.5) },
    uAspect:     { value: new THREE.Vector2(1, 1) },
    uRadius:     { value: H.radius },
    uFeather:    { value: H.feather },
    uMagnify:    { value: H.magnify },
    uBarrel:     { value: H.barrel },
    uFringe:     { value: H.fringe },
    uFringeFrom: { value: H.fringeFrom },
    uStrength:   { value: 0 },
  };
  const material = new THREE.ShaderMaterial({ uniforms, vertexShader, fragmentShader, depthTest: false });
  const geometry = new THREE.PlaneGeometry(2, 2);
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(geometry, material));
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  // Cached geometry (viewport px). The mask is fixed; the section scrolls,
  // so its top is kept in document px and offset by scrollY per frame.
  const box = { left: 0, top: 0, width: 1, height: 1 };      // the mask
  const hero = { left: 0, right: 0, docTop: 0, height: 0 };  // the section
  let fadeIn = H.fadeIn(), fadeOut = H.fadeOut();
  function readDurations() { fadeIn = H.fadeIn(); fadeOut = H.fadeOut(); }
  function measureHero() {
    const r = section.getBoundingClientRect();
    hero.left = r.left;
    hero.right = r.right;
    hero.docTop = r.top + window.scrollY;
    hero.height = r.height;
  }

  let w = 0, h = 0;
  function layout() {
    const m = el.getBoundingClientRect();
    box.left = m.left; box.top = m.top; box.width = m.width || 1; box.height = m.height || 1;
    measureHero();
    w = Math.max(1, Math.round(m.width));
    h = Math.max(1, Math.round(m.height));
    renderer.setSize(w, h, false);
    post.setSize(w, h);
    const min = Math.min(w, h);
    uniforms.uAspect.value.set(w / min, h / min);

    // Where the video's picture actually is: object-fit: cover inside the
    // <video> box the CSS lays out, so the canvas lines up with it exactly.
    const v = video.getBoundingClientRect();
    const iw = video.videoWidth || 16, ih = video.videoHeight || 9;
    const s = Math.max(v.width / iw, v.height / ih);
    const cw = iw * s, ch = ih * s;
    const cl = v.left + (v.width - cw) / 2, ct = v.top + (v.height - ch) / 2;
    uniforms.uScale.value.set(m.width / cw, m.height / ch);
    uniforms.uOffset.value.set((m.left - cl) / cw, 1 - (m.top - ct + m.height) / ch);
  }

  // A failure while building gives the WebGL context back; the loader marks `fx-failed`.
  let post = null;
  try {
    post = await createPost(THREE, renderer, scene, camera, { surface: 'dark', quality });
    layout();
  } catch (err) {
    if (post) post.dispose();
    texture.dispose();
    material.dispose();
    geometry.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
    throw err;
  }

  // Cursor: raw position, to know whether it is over the hero.
  let mx = -1, my = -1, pointerIn = false;
  const onMove = (e) => { mx = e.clientX; my = e.clientY; pointerIn = true; };
  const onLeave = (e) => { if (!e.relatedTarget) pointerIn = false; };
  window.addEventListener('mousemove', onMove, { passive: true });
  document.addEventListener('mouseout', onLeave);
  window.addEventListener('resize', layout);
  window.addEventListener('load', layout);
  video.addEventListener('loadedmetadata', layout);
  video.addEventListener('resize', layout);
  media.reduced.addEventListener('change', readDurations);

  let progress = 0;          // 0..1 toward full strength, linear in time
  let live = false;
  let checked = false;       // cross-origin check done
  let stopped = false;

  function setLive(on) {
    if (on === live) return;
    live = on;
    canvas.classList.toggle('is-live', on);
  }

  function mode() {
    if (!quality.heroLens || media.phone.matches || media.reduced.matches) return 'off';
    return document.body.classList.contains('is-touch') ? 'drift' : 'cursor';
  }

  function videoReady() {
    return video.readyState >= 2 && !video.error && video.videoWidth > 0;
  }

  // Safari's native HLS without CORS taints the video: drawing it would throw
  // inside WebGL. Test once on a 1x1 2D canvas before the first upload.
  function tainted() {
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      const x = c.getContext('2d');
      x.drawImage(video, 0, 0, 1, 1);
      x.getImageData(0, 0, 1, 1);
      return false;
    } catch (_) {
      return true;
    }
  }

  // A modal is open over the page (main.js locks the body's scroll for each one).
  const covered = () => document.body.style.overflow === 'hidden';

  // Returns false when nothing was drawn, so the governor does not judge the frame.
  function frame(dt, t) {
    if (stopped) return false;
    const m = mode();
    const ready = videoReady() && !covered();

    let target = 0;
    if (ready && m === 'drift') target = 1;
    if (ready && m === 'cursor') {
      const top = hero.docTop - window.scrollY;
      target = pointerIn && mx >= hero.left && mx <= hero.right
        && my >= top && my <= top + hero.height ? 1 : 0;
    }

    if (!videoReady()) {
      progress = 0;                                  // no picture: poster / video shows, no canvas
    } else {
      const dur = target > progress ? fadeIn : fadeOut;
      const stepP = dur > 0 ? dt / dur : 1;
      progress = target > progress
        ? Math.min(target, progress + stepP)
        : Math.max(target, progress - stepP);
    }
    const strength = ease(progress);

    if (strength < H.liveFloor) {                    // nothing to show: today's page
      setLive(false);
      return false;
    }

    if (!checked) {
      checked = true;
      if (tainted()) {
        console.info('[fx] hero lens off: the video is cross-origin without CORS');
        stop(true);
        return false;
      }
    }

    // Lens centre, screen uv (y up).
    if (m === 'drift') {
      const s = t / 1000, D = H.drift;
      uniforms.uCenter.value.set(
        D.centre[0] + D.ax * Math.sin(2 * Math.PI * D.fx * s),
        D.centre[1] + D.ay * Math.sin(2 * Math.PI * D.fy * s),
      );
    } else {
      const f = window.lscFocus;
      const fx = f ? f.x : mx, fy = f ? f.y : my;
      uniforms.uCenter.value.set((fx - box.left) / box.width, 1 - (fy - box.top) / box.height);
    }
    uniforms.uStrength.value = strength;

    post.render(t, strength);
    setLive(true);
    return true;
  }

  function onQuality(q, step) {
    if (step === 'dpr') {
      renderer.setPixelRatio(dpr());
      post.setPixelRatio(dpr());
      layout();
    } else if (step === 'bloom') {
      post.setBloom(q.bloom);
    } else if (step === 'heroLens' && !q.heroLens) {
      stop(false);                                   // the governor gave up on the lens
    }
  }

  function onSleep() {
    // Off screen: hide, and start from zero next time (fade in again).
    progress = 0;
    setLive(false);
  }

  function dispose() {
    window.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseout', onLeave);
    window.removeEventListener('resize', layout);
    window.removeEventListener('load', layout);
    video.removeEventListener('loadedmetadata', layout);
    video.removeEventListener('resize', layout);
    media.reduced.removeEventListener('change', readDurations);
    post.dispose();
    texture.dispose();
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
    if (failed) el.classList.add('fx-failed');
    dispose();
  }

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    console.info('[fx] hero lens off: WebGL context lost');
    stop(true);
  });

  unregister = governor.register({ el: section, frame, onQuality, onSleep, dispose, maxDpr: dprCap });
}
