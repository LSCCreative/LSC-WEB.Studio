/* ==========================================================================
   LSC Creative: the cinema lens (one model, two mounts: Process and Contact)
   --------------------------------------------------------------------------
   A 50mm cine prime built from code, in millimetres:

     mount   steel PL mount with bayonet lugs
     rear    rear barrel, iris gear ring and T-stop scale
     focus   focus ring: gear, distance scale (feet + metric), knurled grip
     front   front housing, rust accent band, engraved "LSC CREATIVE" ring
     glass   seven coated elements (one cemented pair), edges inked black
     iris    nine shingled aperture blades between two plates

   Turned parts are lathed from cross-sections whose corners are chamfered
   and split into separate flat runs, so every machined edge carries its own
   thin line of light. Gears and blades are extruded. Scales and the front
   ring are engraved by drawing CS-Felice-Mono into canvas textures.

   Two levels of detail: `high` (desktop: real glass transmission, 128
   segments, bevelled gears) and `low` (touch: see-through glass, 48 segments).

   Lighting is an environment only: a studio of softboxes and strip lights
   turned into a PMREM map, the way lens product films are lit.

   The lens axis is local +Y inside `inner`; `root` faces the front of the
   lens toward +Z (the camera) until a mount turns it.
   ========================================================================== */

import { lens as L } from './tokens.js';

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/* --- Profiles ----------------------------------------------------------- */

// Cut every corner of a closed (r, z) polygon by `c` mm. A point may carry a
// third value to override its chamfer (0 = sharp).
function chamfer(pts, c) {
  const n = pts.length, out = [];
  for (let i = 0; i < n; i++) {
    const p = pts[i], a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n];
    const k0 = p[2] ?? c;
    if (!k0) { out.push([p[0], p[1]]); continue; }
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]);
    const lb = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const k = Math.min(k0, la * 0.4, lb * 0.4);
    out.push([p[0] + (a[0] - p[0]) / la * k, p[1] + (a[1] - p[1]) / la * k]);
    out.push([p[0] + (b[0] - p[0]) / lb * k, p[1] + (b[1] - p[1]) / lb * k]);
  }
  out.push(out[0]);
  return out;
}

// Split a polyline into runs wherever it turns more than `maxTurn`: each run
// is lathed on its own, so its edges stay crisp instead of being smoothed.
function runs(poly, maxTurn = 20 * DEG) {
  const out = [];
  let cur = [poly[0]];
  for (let i = 1; i < poly.length; i++) {
    cur.push(poly[i]);
    if (i < poly.length - 1) {
      const ax = poly[i][0] - poly[i - 1][0], ay = poly[i][1] - poly[i - 1][1];
      const bx = poly[i + 1][0] - poly[i][0], by = poly[i + 1][1] - poly[i][1];
      const cos = (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by) || 1);
      if (Math.acos(clamp(cos, -1, 1)) > maxTurn) { out.push(cur); cur = [poly[i]]; }
    }
  }
  out.push(cur);
  return out.filter((r) => r.length > 1);
}

// Which way a run faces: 'in' (toward the axis), 'out' (away), or 'face'.
function facing(run) {
  const a = run[0], b = run[run.length - 1];
  const dr = b[0] - a[0], dz = b[1] - a[1];
  const nr = dz / (Math.hypot(dr, dz) || 1);        // lathe normal = (dz, -dr)
  return nr < -0.7 ? 'in' : nr > 0.7 ? 'out' : 'face';
}

/* --- Engraving ---------------------------------------------------------- */

// Waits up to `waitMs` for the engraving font. Returns the load promise, so a
// font that arrives later can still repaint the engraved textures.
async function fontReady(family, waitMs) {
  const load = document.fonts.load(`48px "${family}"`).catch(() => []);
  const inTime = await Promise.race([load.then(() => true), new Promise((r) => setTimeout(() => r(false), waitMs))]);
  return { inTime, load };
}

function canvasTexture(THREE, renderer, c) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return t;
}

// Text along a circle: 'top' reads left to right over the top, 'bottom' under it.
function arcText(x, text, cx, cy, r, track, where) {
  const chars = [...text];
  const widths = chars.map((ch) => x.measureText(ch).width + track);
  const total = widths.reduce((s, w) => s + w, 0) - track;
  const dir = where === 'top' ? 1 : -1;
  let a = (where === 'top' ? -Math.PI / 2 : Math.PI / 2) - dir * total / 2 / r;
  chars.forEach((ch, i) => {
    const half = (widths[i] - track) / 2;
    a += dir * half / r;
    x.save();
    x.translate(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    x.rotate(a + (where === 'top' ? Math.PI / 2 : -Math.PI / 2));
    x.fillText(ch, 0, 0);
    x.restore();
    a += dir * (half + track) / r;
  });
}

// The front ring: "LSC CREATIVE" over the top, the spec under it, hairlines
// and a fine tick ring. Mapped by RingGeometry's planar UVs (outer radius = edge).
function ringTexture(THREE, renderer, { inner, outer, size, font, paint, bg }) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const x = c.getContext('2d');
  const k = size / 2 / outer, m = size / 2;
  const draw = () => {
  x.clearRect(0, 0, size, size);
  x.fillStyle = bg;
  x.fillRect(0, 0, size, size);

  x.strokeStyle = paint;
  x.lineWidth = Math.max(1, 0.16 * k);
  x.globalAlpha = 0.5;
  for (const r of [inner + 0.9, outer - 0.9]) {
    x.beginPath(); x.arc(m, m, r * k, 0, TAU); x.stroke();
  }
  // Tick ring on the inner hairline, broken where the text runs.
  x.globalAlpha = 0.38;
  for (let i = 0; i < 240; i++) {
    const a = i / 240 * TAU;
    if (Math.abs(Math.sin(a)) > 0.55) continue;
    const r0 = (inner + 0.9) * k, r1 = (inner + (i % 5 ? 1.5 : 2.0)) * k;
    x.beginPath();
    x.moveTo(m + Math.cos(a) * r0, m + Math.sin(a) * r0);
    x.lineTo(m + Math.cos(a) * r1, m + Math.sin(a) * r1);
    x.stroke();
  }

  const rMid = (inner + outer) / 2 + 0.25;
  x.globalAlpha = 1;
  x.fillStyle = paint;
  x.textAlign = 'center';
  x.textBaseline = 'middle';
  x.font = `${2.7 * k}px "${font}", monospace`;
  arcText(x, L.engraving, m, m, rMid * k, 0.95 * k, 'top');
  x.globalAlpha = 0.72;
  x.font = `${1.75 * k}px "${font}", monospace`;
  arcText(x, L.engravingSpec, m, m, rMid * k, 0.55 * k, 'bottom');
  x.globalAlpha = 1;
  };
  draw();
  const t = canvasTexture(THREE, renderer, c);
  t.userData.repaint = draw;
  return t;
}

// A scale band around a ring: u = around the lens, v = along the axis (top
// of the canvas = front). Each row repeats on both sides of the lens.
function scaleTexture(THREE, renderer, { width, lengthMm, circMm, rows, font, bg }) {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = Math.max(64, Math.round(width * lengthMm / circMm));
  const x = c.getContext('2d');
  const k = c.width / circMm;                       // px per mm
  const draw = () => {
  x.clearRect(0, 0, c.width, c.height);
  x.fillStyle = bg;
  x.fillRect(0, 0, c.width, c.height);
  x.textAlign = 'center';
  x.textBaseline = 'middle';
  for (const side of [0.25, 0.75]) {               // +X side and -X side
    for (const row of rows) {
      const span = row.spanMm * k, n = row.labels.length;
      const x0 = side * c.width - span / 2;
      x.fillStyle = row.color;
      x.strokeStyle = row.color;
      x.globalAlpha = row.alpha ?? 1;
      x.font = `${row.sizeMm * k}px "${font}", monospace`;
      x.lineWidth = Math.max(1, 0.18 * k);
      row.labels.forEach((label, i) => {
        const px = x0 + span * (n === 1 ? 0.5 : i / (n - 1));
        x.fillText(label, px, row.yMm * k);
        if (row.tick) {
          x.beginPath();
          x.moveTo(px, row.tick[0] * k);
          x.lineTo(px, row.tick[1] * k);
          x.stroke();
          if (i < n - 1) {                          // minor ticks between labels
            const step = span / (n - 1);
            for (let j = 1; j < 4; j++) {
              const mx = px + step * j / 4;
              x.beginPath();
              x.moveTo(mx, row.tick[0] * k);
              x.lineTo(mx, (row.tick[0] + (row.tick[1] - row.tick[0]) * 0.55) * k);
              x.stroke();
            }
          }
        }
      });
    }
  }
  x.globalAlpha = 1;
  };
  draw();
  const t = canvasTexture(THREE, renderer, c);
  t.userData.repaint = draw;
  return t;
}

/* --- Studio environment ------------------------------------------------- */

function studio(THREE, renderer, look) {
  const env = new THREE.Scene();
  env.background = new THREE.Color().setScalar(look.room);
  const geos = [], mats = [];
  const panel = (w, h, v, pos, tint) => {
    const g = new THREE.PlaneGeometry(w, h);
    const m = new THREE.MeshBasicMaterial({ color: new THREE.Color(tint || 0xffffff).multiplyScalar(v), side: THREE.DoubleSide });
    const p = new THREE.Mesh(g, m);
    p.position.set(...pos);
    p.lookAt(0, 0, 0);
    env.add(p); geos.push(g); mats.push(m);
  };
  panel(9, 3.2, look.top, [0, 5, 0.5]);              // overhead softbox
  panel(7, 4.5, look.soft, [-4.5, 2.2, 4.5]);        // big front-left soft source: the barrel's gradient
  panel(10, 0.45, look.strip, [0, 2.4, 3.6]);        // key strip: one long line down the barrel
  panel(0.45, 8, look.strip * 0.6, [3.2, 0.6, 3.6]); // upright strip: a line when the lens faces the camera
  panel(10, 0.3, look.under, [0, -2.2, 3.2]);        // under strip: the lower edge line
  panel(1.4, 5, look.side, [-5.5, 0.8, 1.5]);        // side box, left
  panel(1.0, 4, look.side * 0.55, [5.5, 0.4, -1.5]); // side box, right
  panel(4, 4, look.kick, [0, 0.5, -6], 0xfff4ea);    // warm kick from behind
  const pm = new THREE.PMREMGenerator(renderer);
  const rt = pm.fromScene(env, L.studio.blur);
  pm.dispose();
  geos.forEach((g) => g.dispose());
  mats.forEach((m) => m.dispose());
  return rt;
}

/* --- Materials ---------------------------------------------------------- */

// Adds a fresnel rim light (rust, for hover) and, for the blades, a clip
// to the iris housing's radius. Uniform objects are shared per part group.
function patch(mat, rim, clip) {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uRim = rim.uRim;
    sh.uniforms.uRimColor = rim.uRimColor;
    sh.uniforms.uRimPower = rim.uRimPower;
    sh.uniforms.uRimBase = rim.uRimBase;
    let fs = 'uniform float uRim;\nuniform vec3 uRimColor;\nuniform float uRimPower;\nuniform float uRimBase;\n' + sh.fragmentShader;
    fs = fs.replace('#include <opaque_fragment>',
      'outgoingLight += uRimColor * uRim * mix(uRimBase, 1.0, pow(1.0 - saturate(dot(normalize(normal), normalize(vViewPosition))), uRimPower));\n#include <opaque_fragment>');
    if (clip) {
      sh.uniforms.uClipC = clip.uClipC;
      sh.uniforms.uClipA = clip.uClipA;
      sh.uniforms.uClipR = clip.uClipR;
      sh.vertexShader = 'varying vec3 vWPos;\n' + sh.vertexShader.replace('#include <project_vertex>',
        '#include <project_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      fs = 'varying vec3 vWPos;\nuniform vec3 uClipC;\nuniform vec3 uClipA;\nuniform float uClipR;\n' + fs.replace('#include <clipping_planes_fragment>',
        '#include <clipping_planes_fragment>\n{ vec3 d = vWPos - uClipC; if (length(d - dot(d, uClipA) * uClipA) > uClipR) discard; }');
    }
    sh.fragmentShader = fs;
  };
  mat.customProgramCacheKey = () => (clip ? 'lsc-rim-clip' : 'lsc-rim');
  return mat;
}

/* --- The model ---------------------------------------------------------- */

/**
 * @param THREE     three.js namespace
 * @param renderer  the mount's WebGLRenderer (for the environment and anisotropy)
 * @param opts.detail   'high' | 'low'
 * @param opts.surface  'light' | 'dark' (section surface: changes the studio)
 */
export async function createLens(THREE, renderer, { detail = 'high', surface = 'light' } = {}) {
  const { mergeGeometries } = await import('three/addons/utils/BufferGeometryUtils.js');
  const font = await fontReady(L.engravingFont, L.fontWaitMs);

  const high = detail === 'high';
  const seg = L.segments[high ? 'high' : 'low'];
  const M = L.material;
  const disposables = [];
  const keep = (o) => { disposables.push(o); return o; };

  // Rim uniforms per group (hover lights one group at a time).
  const rimColor = new THREE.Color(L.rim.color());
  const rims = {};
  for (const g of ['barrel', 'glass', 'blades']) {
    rims[g] = { uRim: { value: 0 }, uRimColor: { value: rimColor }, uRimPower: { value: L.rim.power }, uRimBase: { value: L.rim.base } };
  }
  const clipU = { uClipC: { value: new THREE.Vector3() }, uClipA: { value: new THREE.Vector3(0, 1, 0) }, uClipR: { value: 1 } };

  const physical = (opts, group, clip) =>
    keep(patch(new THREE.MeshPhysicalMaterial(opts), rims[group], clip));

  // Barrel materials (one set, shared by every barrel part).
  const mat = {
    anodized: physical(M.anodized, 'barrel'),
    grip:     physical(M.grip, 'barrel'),
    steel:    physical(M.steel, 'barrel'),
    interior: physical(M.interior, 'barrel'),
    paint:    physical({ color: M.paint, roughness: 0.5, metalness: 0 }, 'barrel'),
    accent:   physical({ ...M.accent, color: new THREE.Color(L.rim.color()) }, 'barrel'),
    edge:     physical(M.interior, 'glass'),
    blades:   physical({ ...M.blades, side: THREE.DoubleSide }, 'blades', clipU),
    irisBody: physical(M.anodized, 'blades'),
  };

  // Lathe a closed cross-section: outward runs in `outer`, bore runs in `inner`.
  function shell(pts, outer, inner = mat.interior, c = L.chamfer) {
    const poly = chamfer(pts, c);
    const byMat = new Map();
    for (const run of runs(poly)) {
      const m = facing(run) === 'in' ? inner : outer;
      const g = new THREE.LatheGeometry(run.map(([r, z]) => new THREE.Vector2(r, z)), seg);
      if (!byMat.has(m)) byMat.set(m, []);
      byMat.get(m).push(g);
    }
    const group = new THREE.Group();
    for (const [m, gs] of byMat) {
      const geo = keep(mergeGeometries(gs));
      gs.forEach((g) => g.dispose());
      group.add(new THREE.Mesh(geo, m));
    }
    return group;
  }

  // A thin open band (cylinder) for an engraved scale, lifted 0.15mm off its ring.
  const engraved = [];                              // canvas textures drawn with the engraving font
  function band(r, z0, z1, map) {
    engraved.push(map);
    const g = keep(new THREE.LatheGeometry([new THREE.Vector2(r, z0), new THREE.Vector2(r, z1)], seg));
    const m = physical({ ...M.anodized, color: 0xffffff, map: keep(map) }, 'barrel');
    return new THREE.Mesh(g, m);
  }

  // An extruded ring around the axis (gears, lugs): a 2D outline in the lens
  // cross-plane, extruded along the axis from z0 to z1.
  function extrudeRing(shape, z0, z1, m, bevel) {
    const b = bevel && high ? 0.3 : 0;
    const g = keep(new THREE.ExtrudeGeometry(shape, {
      depth: z1 - z0 - 2 * b, steps: 1, curveSegments: seg,
      bevelEnabled: b > 0, bevelThickness: b, bevelSize: b * 0.8, bevelSegments: 1,
    }));
    g.rotateX(-Math.PI / 2);                       // extrusion axis -> lens axis (+Y)
    g.translate(0, z0 + b, 0);
    return new THREE.Mesh(g, m);
  }

  function gear(teeth, rootR, tipR, innerR, z0, z1) {
    const s = new THREE.Shape(), step = TAU / teeth;
    for (let i = 0; i < teeth; i++) {
      const a = i * step;
      const p = [[rootR, a], [tipR, a + 0.24 * step], [tipR, a + 0.5 * step], [rootR, a + 0.74 * step]];
      p.forEach(([r, t], j) => (i === 0 && j === 0 ? s.moveTo : s.lineTo).call(s, Math.cos(t) * r, Math.sin(t) * r));
    }
    s.closePath();
    const hole = new THREE.Path();
    hole.absarc(0, 0, innerR, 0, TAU, true);
    s.holes.push(hole);
    return extrudeRing(s, z0, z1, mat.grip, true);
  }

  const inner = new THREE.Group();                  // millimetres, axis +Y
  inner.scale.setScalar(L.scale);
  inner.rotation.x = Math.PI / 2;                   // lens front -> +Z
  const root = new THREE.Group();
  root.add(inner);

  const paint = M.paint;
  const bg = M.anodized.color;
  const texW = L.texture[high ? 'high' : 'low'];

  /* Mount: steel PL mount, four bayonet lugs. */
  const mount = new THREE.Group();
  mount.add(shell([[29, -10], [29, 0], [34, 0], [34, 4], [25.5, 4], [25.5, -10]], mat.steel, mat.steel));
  for (let i = 0; i < 4; i++) {
    const a0 = i * TAU / 4 + 0.2, a1 = a0 + 0.62;
    const s = new THREE.Shape();
    s.absarc(0, 0, 31.6, a0, a1, false);
    s.absarc(0, 0, 28.6, a1, a0, true);
    s.closePath();
    mount.add(extrudeRing(s, -7.5, -4.5, mat.steel, true));
  }

  /* Rear barrel, iris gear and T-stop scale. */
  const rear = new THREE.Group();
  rear.add(shell([
    [36, 4], [36, 7.5], [35.3, 8.2, 0.2], [35.3, 9.6, 0.2], [36, 10.3], [36, 12.5], [35.3, 13.2, 0.2],
    [35.3, 14.6, 0.2], [36, 15.3], [36, 46], [30, 46], [30, 4],
  ], mat.anodized));
  rear.add(gear(L.teeth.iris, 37.4, 38.8, 35.5, 21.5, 29.5));
  rear.add(shell([[37.3, 30.5], [37.3, 42.5], [35.8, 42.5], [35.8, 30.5]], mat.anodized));
  rear.add(band(37.45, 31.5, 41.5, scaleTexture(THREE, renderer, {
    width: texW, lengthMm: 10, circMm: TAU * 37.45, font: L.engravingFont, bg,
    rows: [{ labels: L.irisScale.map((t, i) => (i === 0 ? 'T' + t : t)), spanMm: 46, yMm: 4.2, sizeMm: 2.3, color: paint, tick: [7.2, 9.4] }],
  })));

  /* Focus ring: gear, distance scale, knurled grip. */
  const focus = new THREE.Group();
  const knurl = [];
  for (let z = 75; z < 83.5; z += 1.4) knurl.push([42.3, z + 0.35, 0], [41.8, z + 0.7, 0], [42.3, z + 1.05, 0]);
  focus.add(shell([
    [41.8, 47], [41.8, 74.5, 0.3], ...knurl, [41.8, 84], [37.5, 84], [37.5, 47],
  ], mat.anodized));
  focus.add(gear(L.teeth.focus, 42.6, 44.1, 41.0, 47, 55.5));
  focus.add(band(41.95, 57.5, 73.5, scaleTexture(THREE, renderer, {
    width: texW, lengthMm: 16, circMm: TAU * 41.95, font: L.engravingFont, bg,
    rows: [
      { labels: L.focusScale, spanMm: 74, yMm: 4.0, sizeMm: 2.4, color: paint, tick: [6.6, 8.6] },
      { labels: L.focusMetric, spanMm: 74, yMm: 12.0, sizeMm: 1.7, color: L.rim.color(), alpha: 0.95, tick: [9.4, 10.4] },
    ],
  })));

  /* Front housing: flared shade, rust band, engraved front ring, index mark. */
  const front = new THREE.Group();
  front.add(shell([
    [40, 84], [40, 98], [47.5, 106], [47.5, 121.5], [44.5, 121.5], [44.5, 119], [36, 119], [36, 114], [34.5, 113], [34.5, 84],
  ], mat.anodized));
  front.add(shell([[40, 90.6], [40.4, 90.9], [40.4, 92.4], [40, 92.7]], mat.accent, mat.accent, 0.15));
  const ringMap = keep(ringTexture(THREE, renderer, {
    inner: 36, outer: 44.5, size: high ? 2048 : 1024, font: L.engravingFont, paint, bg,
  }));
  engraved.push(ringMap);
  const ringMat = physical({
    ...M.anodized, color: 0xffffff, map: ringMap,
    emissive: new THREE.Color(L.ringGlow.color()), emissiveMap: ringMap, emissiveIntensity: 0,
  }, 'barrel');
  const ringTint = new THREE.Color(L.ringGlow.color());     // the paint fades to this as the ring glows
  const ringGeo = keep(new THREE.RingGeometry(36.05, 44.45, seg, 1));
  ringGeo.rotateX(-Math.PI / 2);
  ringGeo.translate(0, 119.05, 0);
  front.add(new THREE.Mesh(ringGeo, ringMat));
  for (const [x, z, w, h] of [[0, -40.15, 0.9, 0.3], [40.15, 0, 0.3, 0.9]]) {   // index marks: top and side
    const g = keep(new THREE.BoxGeometry(w, 5, h));
    const mk = new THREE.Mesh(g, mat.paint);
    mk.position.set(x, 88, z);
    front.add(mk);
  }

  /* Glass: front vertex z, radius, front/rear radii of curvature (+ = convex), centre thickness. */
  const elements = [
    { r: 33,   zf: 117,  Rf: 75,   Rr: -150, t: 8 },
    { r: 29.5, zf: 106,  Rf: 65,   Rr: 180,  t: 11 },
    { r: 25.5, zf: 92,   Rf: 48,   Rr: 400,  t: 10 },
    { r: 25.5, zf: 81.9, Rf: -400, Rr: 90,   t: 5, flint: true },
    { r: 21,   zf: 44,   Rf: -60,  Rr: -150, t: 3 },
    { r: 24,   zf: 34,   Rf: 70,   Rr: 70,   t: 10 },
    { r: 22,   zf: 2,    Rf: 120,  Rr: 60,   t: 8 },
  ];
  const sag = (R, x) => Math.sign(R) * (Math.abs(R) - Math.sqrt(R * R - x * x));
  const glass = elements.map((e) => {
    const n = high ? 18 : 8, zr = e.zf - e.t, pts = [];
    for (let i = 0; i <= n; i++) { const x = e.r * i / n; pts.push([x, zr + sag(e.Rr, x)]); }
    for (let i = n; i >= 0; i--) { const x = e.r * i / n; pts.push([x, e.zf - sag(e.Rf, x)]); }
    const gm = high
      ? physical({
        ...M.glass, ...(e.flint ? M.flint : {}), metalness: 0,
        thickness: e.t * L.scale * 0.35, specularIntensity: 1,   // less refraction: no page seen through the barrel
      }, 'glass')
      : physical({ ...M.glassLow, metalness: 0, transparent: true, depthWrite: false }, 'glass');
    const node = new THREE.Group();
    const faces = [], edges = [];
    for (const run of runs(pts, 30 * DEG)) {
      const g = new THREE.LatheGeometry(run.map(([r, z]) => new THREE.Vector2(r, z)), seg);
      (facing(run) === 'out' ? edges : faces).push(g);
    }
    for (const [gs, m] of [[faces, gm], [edges, mat.edge]]) {
      if (!gs.length) continue;
      const geo = keep(mergeGeometries(gs));
      gs.forEach((g) => g.dispose());
      node.add(new THREE.Mesh(geo, m));
    }
    // Elements turn and lift about their own centre (fan-out), so they sit in a pivot.
    const zc = e.zf - e.t / 2;
    node.position.y = -zc;
    const pivot = new THREE.Group();
    pivot.position.y = zc;
    pivot.add(node);
    pivot.userData = { zc, zf: e.zf, r: e.r, t: e.t };
    return pivot;
  });

  /* Iris: housing plates and nine shingled blades. */
  const iris = new THREE.Group();
  iris.position.y = 51;
  iris.add(shell([
    [31.5, -2.2], [31.5, 2.2], [27.5, 2.2], [27.5, 1.5, 0.15], [31, 1.5, 0], [31, -1.5, 0], [27.5, -1.5, 0.15], [27.5, -2.2],
  ], mat.irisBody, mat.irisBody, 0.3));
  const blades = new THREE.Group();
  iris.add(blades);
  const W = 22, Lb = 36, bulge = 3.2;
  const bladeShape = new THREE.Shape();
  bladeShape.moveTo(0, -W);
  bladeShape.quadraticCurveTo(2 * bulge, 0, 0, W);  // the edge the light passes: bows outward, rounding the hole
  bladeShape.lineTo(Lb, W);
  bladeShape.lineTo(Lb, -W);
  bladeShape.closePath();
  const bladeGeo = keep(new THREE.ExtrudeGeometry(bladeShape, { depth: 0.22, bevelEnabled: false, curveSegments: high ? 24 : 10 }));
  bladeGeo.rotateX(-Math.PI / 2);
  bladeGeo.translate(0, -0.11, 0);
  const bladeMeshes = [];
  for (let i = 0; i < L.blades; i++) {
    const holder = new THREE.Group();
    holder.rotation.y = i * TAU / L.blades;
    const b = new THREE.Mesh(bladeGeo, mat.blades);
    b.rotation.x = L.aperture.shingleDeg * DEG;     // shingle: each overlaps the next
    holder.add(b);
    blades.add(holder);
    bladeMeshes.push(b);
  }
  const clipR = L.aperture.clipR;

  function setAperture(open) {
    const o = clamp(open, 0, 1);
    const A = L.aperture, h = A.holeMin + (A.holeMax - A.holeMin) * o;   // radius of the hole, mm
    bladeMeshes.forEach((b) => { b.position.x = h - bulge; });
    blades.rotation.y = o * L.aperture.twistDeg * DEG;
  }
  setAperture(L.aperture.closed);

  inner.add(mount, rear, focus, front, iris, ...glass);

  /* Environment. */
  let envRT = null;
  function setSurface(s) {
    const look = L.studio[s] || L.studio.light;
    if (envRT) envRT.dispose();
    envRT = studio(THREE, renderer, look);
    return { env: envRT.texture, intensity: look.intensity, exposure: look.exposure };
  }
  const look = setSurface(surface);

  const tmpC = new THREE.Vector3(), tmpA = new THREE.Vector3();
  const model = {
    root,
    inner,
    parts: { mount, rear, focus, front, iris, glass },
    base: {
      mount: mount.position.y, rear: rear.position.y, focus: focus.position.y, front: front.position.y,
      iris: iris.position.y, glass: glass.map((g) => g.userData),
    },
    // Faces the mounts need to keep parts from passing through each other (mm).
    dims: { frontFace: 121.5, mountRear: -10, rearFront: 46, focusRear: 47, irisHalf: 2.2 },
    onChange: null,                                 // set by a mount: called when it must redraw
    env: look.env,
    envIntensity: look.intensity,
    exposure: look.exposure,
    setAperture,

    // 0..1 rust rim on one group: 'barrel' | 'glass' | 'blades'
    setRim(group, amount) { rims[group].uRim.value = amount; },
    // 0..1 rust glow on the engraved front ring. The paint alone is near white, so
    // rust light added to it would not read: the paint dims toward the glow colour
    // as the glow comes up, and the engraving itself turns rust.
    setRingGlow(amount) {
      const a = clamp(amount, 0, 1);
      ringMat.emissiveIntensity = a * L.ringGlow.intensity;
      ringMat.color.setRGB(1, 1, 1).lerp(ringTint, a * L.ringGlow.tint);
    },

    setSurface(s) {
      const l = setSurface(s);
      this.env = l.env; this.envIntensity = l.intensity; this.exposure = l.exposure;
      return l;
    },

    // Call before each render: keeps the blade clip on the iris housing.
    update() {
      iris.updateWorldMatrix(true, false);
      tmpC.setFromMatrixPosition(iris.matrixWorld);
      tmpA.set(0, 1, 0).transformDirection(iris.matrixWorld);
      clipU.uClipC.value.copy(tmpC);
      clipU.uClipA.value.copy(tmpA);
      clipU.uClipR.value = clipR * L.scale * root.scale.x;
    },

    dispose() {
      disposed = true;
      if (envRT) envRT.dispose();
      disposables.forEach((d) => d && d.dispose && d.dispose());
    },
  };

  // The font arrived after the wait: engrave again with it.
  let disposed = false;
  if (!font.inTime) {
    font.load.then(() => {
      if (disposed || !document.fonts.check(`48px "${L.engravingFont}"`)) return;
      engraved.forEach((t) => { t.userData.repaint(); t.needsUpdate = true; });
      if (model.onChange) model.onChange();
    });
  }
  return model;
}
