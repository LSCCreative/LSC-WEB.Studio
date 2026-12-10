/* ==========================================================================
   LSC Creative: post-processing stack (shared by every WebGL scene)
   --------------------------------------------------------------------------
   scene -> bloom (dark surfaces only, linear light) -> output (linear to
   sRGB) -> optics (edge chromatic aberration, vignette, grain in one pass,
   on the sRGB picture so grain is even from shadows to highlights).

   Reduced motion: the grain pattern holds still (one seed).

   Every effect is multiplied by `mix` (0..1), passed each frame: a scene
   whose own effect has faded out gets a picture identical to no post at all.
   That is what lets the hero lens hide its canvas over the plain video.

   No three.js at the top level: the add-ons are imported inside
   createPost(), so loading this file never fetches three.js by itself.
   ========================================================================== */

import { post as P, postMap as M, surface as S, media } from './tokens.js';

const OpticsShader = {
  uniforms: {
    tDiffuse:    { value: null },
    uMix:        { value: 0 },
    uAberration: { value: P.aberration.amount },
    uFalloff:    { value: P.aberration.falloff },
    uVigStart:   { value: P.vignette.offset * M.vignetteStart },
    uVigDark:    { value: P.vignette.darkness },
    uGrain:      { value: 0 },
    uGrainSize:  { value: P.grain.size },
    uSeed:       { value: 0 },
    uResolution: { value: null },
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse;
    uniform float uMix, uAberration, uFalloff, uVigStart, uVigDark, uGrain, uGrainSize, uSeed;
    uniform vec2 uResolution;
    varying vec2 vUv;

    float hash(vec2 p) {
      p = fract(p * vec2(123.34, 456.21));
      p += dot(p, p + 45.32);
      return fract(p.x * p.y);
    }

    void main() {
      vec2 c = vUv - 0.5;
      float d = length(c) * 1.41421356;            // 0 centre, 1 corner

      // Chromatic aberration, edge only: grows with distance from the centre.
      vec2 dir = c / max(length(c), 1e-4);
      vec2 off = dir * uAberration * pow(d, uFalloff) * uMix;
      vec4 base = texture2D(tDiffuse, vUv);
      vec4 sr = texture2D(tDiffuse, vUv + off);
      vec4 sb = texture2D(tDiffuse, vUv - off);
      vec3 col = vec3(sr.r, base.g, sb.b);
      // Transparent canvases (an object over the page): the picture is
      // premultiplied, so grain is scaled by coverage and never lands on the page.
      float a = max(base.a, max(sr.a, sb.a));

      // Vignette: darkens toward the corners only (multiplies; never lifts blacks).
      col *= 1.0 - uVigDark * smoothstep(uVigStart, 1.0, d) * uMix;

      // Grain: per-pixel noise, re-seeded at the grain frame rate.
      float n = hash(floor(vUv * uResolution / uGrainSize) + uSeed) - 0.5;
      col += n * uGrain * uMix * a;

      gl_FragColor = vec4(col, a);
    }`,
};

/**
 * @param THREE     the three.js namespace (from the loader)
 * @param renderer  the scene's WebGLRenderer
 * @param scene, camera  what to draw
 * @param opts.surface   'dark' (bloom allowed) or 'light' (never bloom)
 * @param opts.quality   the governor's shared quality object
 * @param opts.samples   MSAA samples for the scene pass (0 = none). The
 *                       composer's targets are never antialiased by the
 *                       canvas, so a 3D object needs this to keep clean edges.
 */
export async function createPost(THREE, renderer, scene, camera, { surface = 'dark', quality, samples = 0 }) {
  const [{ EffectComposer }, { RenderPass }, { UnrealBloomPass }, { ShaderPass }, { OutputPass }] =
    await Promise.all([
      import('three/addons/postprocessing/EffectComposer.js'),
      import('three/addons/postprocessing/RenderPass.js'),
      import('three/addons/postprocessing/UnrealBloomPass.js'),
      import('three/addons/postprocessing/ShaderPass.js'),
      import('three/addons/postprocessing/OutputPass.js'),
    ]);

  const look = S[surface] || S.dark;
  const size = renderer.getSize(new THREE.Vector2());

  const target = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples });
  const composer = new EffectComposer(renderer, target);
  composer.setPixelRatio(renderer.getPixelRatio());
  composer.setSize(size.x, size.y);
  composer.addPass(new RenderPass(scene, camera));

  const bloom = new UnrealBloomPass(size.clone(), 0, P.bloom.radius, P.bloom.threshold);
  let bloomAllowed = look.bloom && quality.bloom;
  bloom.enabled = false;
  composer.addPass(bloom);

  composer.addPass(new OutputPass());

  const optics = new ShaderPass(OpticsShader);
  optics.uniforms.uResolution.value = new THREE.Vector2(size.x, size.y);
  composer.addPass(optics);                          // last: draws to the canvas

  const grainStepMs = 1000 / P.grain.fps;
  let grainFrame = -1;

  return {
    composer,

    // Draw one frame. mix scales every effect; t in ms.
    render(t, mix) {
      bloom.enabled = bloomAllowed && mix > 0;
      bloom.strength = P.bloom.strength * mix;
      optics.uniforms.uMix.value = mix;
      optics.uniforms.uGrain.value = look.grainAmount;
      // Grain moves at its own frame rate; under reduced motion it holds one
      // pattern (P3: "grain is static"), so a redraw never makes it jump.
      const f = media.reduced.matches ? Math.max(grainFrame, 0) : Math.floor(t / grainStepMs);
      if (f !== grainFrame) {
        grainFrame = f;
        optics.uniforms.uSeed.value = (f % 997) * 0.618;
      }
      composer.render();
    },

    setSize(w, h) {
      composer.setSize(w, h);
      optics.uniforms.uResolution.value.set(w, h);
    },

    setPixelRatio(dpr) {
      composer.setPixelRatio(dpr);
    },

    setBloom(on) {
      bloomAllowed = look.bloom && on;
    },

    dispose() {
      bloom.dispose();
      optics.material.dispose();
      composer.dispose();
    },
  };
}
