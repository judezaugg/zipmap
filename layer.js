/* The diabetes heat map inside a zip code: colour painted onto the 3D city, hover details and "what if" controls.

   Where the numbers come from (everything shown is an ESTIMATE, not a count of patients):
   - data/<zip>.json is built by scripts/build_zip_layer.py. Each cell holds the mix of adults living there
     (Census) and the places nearby. It also carries the model: the chance of diabetes, and of undiagnosed
     diabetes, for every combination of age, sex, race/ethnicity, income, education, insurance, work and
     food stamps, learned from the CDC NHANES blood-test survey (scripts/train_person_model.py).
   - This file mixes the two: a cell's rate = the model's answer averaged over the people who live there.
     Because that is quick arithmetic, the sliders update the whole map instantly.
   - data/dynamic-<zip>.json is the snapshot of current local signals written by scripts/fetch_dynamic.py. */
import * as THREE from 'three';
import { WGS84_ELLIPSOID } from '3d-tiles-renderer/three';

const $ = (id) => document.getElementById(id);
const rad = THREE.MathUtils.degToRad;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const pct = (v, d = 1) => (v * 100).toFixed(d) + '%';
const num = (v) => Math.round(v).toLocaleString('en-US');

// The classic heat-map colours, blue (few people) through green and yellow to red (many). This is Google's
// "Turbo" scale, a rainbow designed so that equal steps in the data look like equal steps in colour.
function turbo(t) {
  const x = 0.12 + 0.85 * Math.min(1, Math.max(0, t));      // skip the near-black blue; run all the way to dark red
  const r = 0.13572138 + x * (4.61539260 + x * (-42.66032258 + x * (132.13108234 + x * (-152.94239396 + x * 59.28637943))));
  const g = 0.09140261 + x * (2.19418839 + x * (4.84296658 + x * (-14.18503333 + x * (4.27729857 + x * 2.82956604))));
  const b = 0.10667330 + x * (12.64194608 + x * (-60.58204836 + x * (110.36276771 + x * (-89.90310912 + x * 27.34824973))));
  return [r, g, b].map((v) => Math.round(255 * Math.min(1, Math.max(0, v))));
}
const LUT = Array.from({ length: 256 }, (_, i) => turbo(i / 255));
const GROUPS = [
  { key: 'agesex', label: 'Age and sex' }, { key: 'race', label: 'Race and ethnicity' },
  { key: 'pov', label: 'Income' }, { key: 'edu', label: 'Education' },
  { key: 'ins', label: 'Health insurance' }, { key: 'emp', label: 'Employment' }, { key: 'snap', label: 'Food stamps' },
];
const KIND_LABEL = { fast_food: 'Fast food', gym: 'Gyms', supermarket: 'Supermarkets', convenience: 'Convenience stores',
  pharmacy: 'Pharmacies', clinic: 'Clinics and doctors' };
const WORKING_AGE = 5;   // the first five age bands (20 to 69) are the ones job and insurance changes touch

export function createLayer({ scene, camera, renderer, getTiles, groundAt, onHoverChange, lookAt }) {
  let data = null, dynamic = null, zip = null, shown = false;
  let metric = 'diabetes';                 // or 'undiagnosed'
  let adjust = { unemp: 1, unins: 1, snap: 1 };   // multipliers on the census baseline (1 = unchanged)
  let base = null, now = null;             // results at census baseline and with the current settings
  let hover = -1, selected = -1;
  const mouse = new THREE.Vector2(), picker = new THREE.Raycaster();

  // ---------------------------------------------------------------- the model, applied to a population mix
  // Index into the model table: age(7) sex(2) race(5) income(3) education(4) insured(2) working(2) food stamps(2).
  function evaluate(mix, target) {
    const P = data.model[target];
    let total = 0;
    for (let a = 0; a < 7; a++) for (let s = 0; s < 2; s++) {
      const was = mix.agesex[a * 2 + s];
      if (!was) continue;
      const ins = mix.ins[a], emp = mix.emp[a];
      let inner = 0;
      for (let r = 0; r < 5; r++) { const wr = mix.race[r]; if (!wr) continue;
        for (let p = 0; p < 3; p++) { const wp = wr * mix.pov[p]; if (!wp) continue;
          for (let e = 0; e < 4; e++) {
            const w = wp * mix.edu[e]; if (!w) continue;
            const at = ((((a * 2 + s) * 5 + r) * 3 + p) * 4 + e) * 8;
            inner += w * (
              (1 - ins) * ((1 - emp) * ((1 - mix.snap) * P[at] + mix.snap * P[at + 1]) + emp * ((1 - mix.snap) * P[at + 2] + mix.snap * P[at + 3])) +
              ins * ((1 - emp) * ((1 - mix.snap) * P[at + 4] + mix.snap * P[at + 5]) + emp * ((1 - mix.snap) * P[at + 6] + mix.snap * P[at + 7])));
          } } }
      total += was * inner;
    }
    return total;
  }

  // A cell's mix under the current "what if" settings.
  function mixOf(c, adj) {
    const u0 = c.unemp, u1 = clamp(u0 * adj.unemp, 0, 0.6);
    return {
      agesex: c.agesex, race: c.race, pov: c.pov, edu: c.edu,
      ins: c.unins.map((u, a) => 1 - clamp(a < WORKING_AGE ? u * adj.unins : u, 0, 1)),
      emp: c.emp.map((e, a) => clamp(a < WORKING_AGE ? e * (1 - u1) / (1 - u0) : e, 0, 1)),
      snap: clamp(c.snap * adj.snap, 0, 1),
    };
  }

  function run(adj) {
    const cells = data.cells, n = cells.length;
    const out = { mix: new Array(n), dm: new Float64Array(n), un: new Float64Array(n), adults: 0, dmN: 0, unN: 0 };
    const ref = { agesex: new Array(14).fill(0), race: new Array(5).fill(0), pov: new Array(3).fill(0), edu: new Array(4).fill(0),
      ins: new Array(7).fill(0), emp: new Array(7).fill(0), snap: 0 };
    const ageW = new Array(7).fill(0);
    cells.forEach((c, i) => {
      const m = out.mix[i] = mixOf(c, adj);
      out.dm[i] = evaluate(m, 'diabetes');
      out.un[i] = Math.min(evaluate(m, 'undiagnosed'), out.dm[i]);
      out.adults += c.adults; out.dmN += c.adults * out.dm[i]; out.unN += c.adults * out.un[i];
      for (const k of ['agesex', 'race', 'pov', 'edu']) m[k].forEach((v, j) => { ref[k][j] += v * c.adults; });
      ref.snap += m.snap * c.adults;
      for (let a = 0; a < 7; a++) {           // insurance and work are "of people that age", so weight by them
        const w = c.adults * (m.agesex[a * 2] + m.agesex[a * 2 + 1]);
        ref.ins[a] += m.ins[a] * w; ref.emp[a] += m.emp[a] * w; ageW[a] += w;
      }
    });
    for (const k of ['agesex', 'race', 'pov', 'edu']) ref[k] = ref[k].map((v) => v / out.adults);
    ref.snap /= out.adults;
    ref.ins = ref.ins.map((v, a) => v / ageW[a]); ref.emp = ref.emp.map((v, a) => v / ageW[a]);
    out.ref = ref;
    return out;
  }

  // Why does this cell differ from the zip as a whole? Swap in the cell's mix one group at a time, in every
  // possible order, and average the effect of each group (Shapley values). The parts add up to the difference.
  const FACT = [1, 1, 2, 6, 24, 120, 720, 5040];
  function explain(i, target) {
    const cell = now.mix[i], ref = now.ref, n = GROUPS.length, v = new Float64Array(1 << n);
    for (let mask = 0; mask < (1 << n); mask++) {
      const m = {};
      GROUPS.forEach((g, k) => { m[g.key] = (mask >> k) & 1 ? cell[g.key] : ref[g.key]; });
      v[mask] = evaluate(m, target);
    }
    const bits = (x) => { let c = 0; while (x) { c += x & 1; x >>= 1; } return c; };
    return GROUPS.map((g, k) => {
      let phi = 0;
      for (let mask = 0; mask < (1 << n); mask++) {
        if ((mask >> k) & 1) continue;
        const s = bits(mask);
        phi += FACT[s] * FACT[n - s - 1] / FACT[n] * (v[mask | (1 << k)] - v[mask]);
      }
      return { label: g.label, value: phi };
    }).concat([{ label: '_ref', value: v[0] }]);
  }

  // ---------------------------------------------------------------- painting the 3D city
  // Instead of putting objects on top of the city, the estimate is painted onto it: every roof, wall and
  // street takes the colour of the cell it stands in. A picture of the cells (the "heat texture") is drawn
  // on a hidden canvas, and a few lines added to the city's own shader look up each point's colour in it.
  const heat = {
    uHeatTex: { value: null }, uHeatMat: { value: new THREE.Matrix4() }, uHeatBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uHeatOn: { value: 0 }, uHeatHover: { value: new THREE.Vector3(0, 0, 0) }, uHeatSel: { value: new THREE.Vector3(0, 0, 0) },
    uSites: { value: [0, 1, 2, 3, 4].map(() => new THREE.Vector3()) },   // suggested screening sites: x, y, walking radius (0 = off)   // hover: x, y in metres, z = cell radius (0 = none)
  };
  function patch(root) {
    root.traverse((o) => {
      const mat = o.material;
      if (!mat || mat.userData.heat) return;
      mat.userData.heat = true;
      mat.onBeforeCompile = (sh) => {
        Object.assign(sh.uniforms, heat);
        sh.vertexShader = 'uniform mat4 uHeatMat;\nvarying vec2 vHeat;\n' + sh.vertexShader.replace('#include <project_vertex>',
          '#include <project_vertex>\n  vHeat = (uHeatMat * modelMatrix * vec4(transformed, 1.0)).xy;');
        sh.fragmentShader = 'uniform sampler2D uHeatTex; uniform vec4 uHeatBox; uniform float uHeatOn; uniform vec3 uHeatHover; uniform vec3 uHeatSel; uniform vec3 uSites[5];\nvarying vec2 vHeat;\n' +
          sh.fragmentShader.replace('#include <dithering_fragment>', `#include <dithering_fragment>
  if (uHeatOn > 0.0) {
    vec2 huv = (vHeat - uHeatBox.xy) / uHeatBox.zw;
    if (huv.x > 0.0 && huv.x < 1.0 && huv.y > 0.0 && huv.y < 1.0) {
      vec4 h = texture2D(uHeatTex, huv);
      float lum = dot(gl_FragColor.rgb, vec3(0.3, 0.59, 0.11));
      gl_FragColor.rgb = mix(gl_FragColor.rgb, h.rgb * (0.68 + 0.6 * lum), h.a * uHeatOn);   // a blanket of colour that keeps the city's own light and shade
    }
    if (uHeatHover.z > 0.0) {
      float d = distance(vHeat, uHeatHover.xy) / uHeatHover.z;
      gl_FragColor.rgb += vec3(0.45) * smoothstep(0.16, 0.0, abs(d - 0.92)) + vec3(0.08) * step(d, 0.92);   // faint ring under the pointer
    }
    for (int k = 0; k < 5; k++) {
      if (uSites[k].z > 0.0) {
        float d = distance(vHeat, uSites[k].xy) / uSites[k].z;
        gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(1.0), 0.95 * smoothstep(0.035, 0.0, abs(d - 1.0)) + 0.12 * step(d, 1.0));   // walking-distance circle
      }
    }
    if (uHeatSel.z > 0.0) {
      float d = distance(vHeat, uHeatSel.xy) / uHeatSel.z;
      gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(1.0), smoothstep(0.14, 0.0, abs(d - 1.0)));           // solid white ring round the selected spot
    }
  }`);
      };
      mat.customProgramCacheKey = () => 'heat5';
      mat.needsUpdate = true;
    });
  }
  let attached = false;
  function attach() {
    if (attached) return;
    attached = true;
    const tiles = getTiles();
    tiles.addEventListener('load-model', (e) => patch(e.scene));
    tiles.forEachLoadedModel((s) => patch(s));
  }

  // Where each cell sits, in metres east and north of the zip centre (the same frame the shader uses).
  let local = null, box = null, outlines = null, frame = null;
  function place(rings) {
    const tiles = getTiles(), g = tiles.group.matrixWorld, [lat0, lng0] = data.center, v = new THREE.Vector3();
    frame = WGS84_ELLIPSOID.getEastNorthUpFrame(rad(lat0), rad(lng0), 0, new THREE.Matrix4()).premultiply(g);
    heat.uHeatMat.value.copy(frame).invert();
    local = data.cells.map((c) => {
      WGS84_ELLIPSOID.getCartographicToPosition(rad(c.lat), rad(c.lng), 0, v).applyMatrix4(g).applyMatrix4(heat.uHeatMat.value);
      return [v.x, v.y];
    });
    outlines = rings.map((ring) => ring.map(([lng, lat]) => {
      WGS84_ELLIPSOID.getCartographicToPosition(rad(lat), rad(lng), 0, v).applyMatrix4(g).applyMatrix4(heat.uHeatMat.value);
      return [v.x, v.y];
    }));
    const pad = 60, xs = outlines.flat().map((p) => p[0]), ys = outlines.flat().map((p) => p[1]);
    box = [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) - Math.min(...xs) + 2 * pad, Math.max(...ys) - Math.min(...ys) + 2 * pad];
    PX_M = Math.max(8, Math.ceil(Math.max(box[2], box[3]) / 1300));      // coarser pixels when several zips share one picture
    knn = null;
    heat.uHeatBox.value.set(...box);
  }

  // The heat map. Colour shows the RATE: of the adults living around a point, what share is estimated to have
  // diabetes (or undiagnosed diabetes).
  // Drawing only, not prediction: the model gives one rate per cell (a spot about 200 m across). To colour the ground
  // between cells, every point takes an average of its K nearest cells, with closer cells and cells with more adults
  // counting more ("nearest neighbours", inverse-distance weighting). That fills the gaps and makes colours grade into
  // each other. Where the nearest lived-in cell is far away (factories, hills, water) the colour slides to the darkest
  // blue, so the whole zip is covered.
  // Colours follow rank: lived-in places are ordered from the lowest rate to the highest and the colour follows that
  // order, so every colour from blue to dark red is used. Zips on screen together share one ranking.
  const K = 6, COARSE = 3, SOFT_M = 70, NEAR_M = 170, FAR_M = 320, STEPS = 256, SKEW = 1.1;
  let PX_M = 8;                                   // metres per canvas pixel; neighbours are worked out every COARSE pixels
  const canvas = document.createElement('canvas'), field = document.createElement('canvas');
  let scale = null;                               // the ranking behind the colours, fixed at the census baseline
  let knn = null;                                 // for each grid point: its K nearest cells, their weights, and how lived-in it is
  function neighbours() {
    if (knn) return knn;
    const cw = Math.ceil(box[2] / PX_M / COARSE), ch = Math.ceil(box[3] / PX_M / COARSE), n = cw * ch, step = PX_M * COARSE;
    const idx = new Int32Array(n * K), wt = new Float32Array(n * K), strength = new Float32Array(n), bi = new Int32Array(K), bd = new Float64Array(K);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const wx = box[0] + (x + 0.5) * step, wy = box[1] + box[3] - (y + 0.5) * step;
      bd.fill(Infinity);
      for (let c = 0; c < local.length; c++) {
        const d = (local[c][0] - wx) ** 2 + (local[c][1] - wy) ** 2;
        if (d >= bd[K - 1]) continue;
        let k = K - 1;
        while (k > 0 && bd[k - 1] > d) { bd[k] = bd[k - 1]; bi[k] = bi[k - 1]; k--; }      // keep the K closest, in order
        bd[k] = d; bi[k] = c;
      }
      const at = (y * cw + x) * K, nearest = Math.sqrt(bd[0]);
      let sum = 0;
      for (let k = 0; k < K; k++) { idx[at + k] = bi[k]; sum += wt[at + k] = data.cells[bi[k]].adults / (bd[k] + SOFT_M * SOFT_M); }
      for (let k = 0; k < K; k++) wt[at + k] /= sum;
      strength[y * cw + x] = 1 - clamp((nearest - NEAR_M) / (FAR_M - NEAR_M), 0, 1);
    }
    return (knn = { cw, ch, idx, wt, strength });
  }
  function smooth(rates) {                        // the neighbour-averaged rate at every grid point
    const { cw, ch, idx, wt } = neighbours(), out = new Float32Array(cw * ch);
    for (let p = 0; p < out.length; p++) { let v = 0; for (let k = 0; k < K; k++) v += wt[p * K + k] * rates[idx[p * K + k]]; out[p] = v; }
    return out;
  }
  function setScale() {
    const ranks = (rates) => {
      const v = smooth(rates), a = [];
      for (let p = 0; p < v.length; p++) if (knn.strength[p] > 0.5) a.push(v[p]);
      a.sort((x, y) => x - y);
      return Float32Array.from({ length: STEPS }, (_, k) => a[Math.floor(k / (STEPS - 1) * (a.length - 1))]);
    };
    scale = { diabetes: ranks(base.dm), undiagnosed: ranks(base.un) };
  }
  function paint() {
    if (!local) return;
    if (!scale) setScale();
    const v = smooth(metric === 'diabetes' ? now.dm : now.un), { cw, ch, strength } = knn, q = scale[metric];
    field.width = cw; field.height = ch;
    const fctx = field.getContext('2d'), img = fctx.createImageData(cw, ch), px = img.data;
    for (let p = 0; p < v.length; p++) {
      let lo = 0, hi = STEPS - 1;                       // where this rate falls in the ranking
      while (lo < hi) { const mid = (lo + hi) >> 1; if (q[mid] < v[p]) lo = mid + 1; else hi = mid; }
      const c = LUT[Math.round(255 * (lo / (STEPS - 1)) ** SKEW * strength[p])];
      px[p * 4] = c[0]; px[p * 4 + 1] = c[1]; px[p * 4 + 2] = c[2]; px[p * 4 + 3] = 255;
    }
    fctx.putImageData(img, 0, 0);
    // Scale up smoothly and keep only what is inside the zip outlines.
    const S = 3, ctx = canvas.getContext('2d');
    canvas.width = Math.ceil(box[2] / PX_M) * S; canvas.height = Math.ceil(box[3] / PX_M) * S;
    const trace = () => { ctx.beginPath(); for (const o of outlines) { o.forEach(([x, y], i) => ctx[i ? 'lineTo' : 'moveTo']((x - box[0]) / PX_M * S, (box[1] + box[3] - y) / PX_M * S)); ctx.closePath(); } };
    ctx.save();
    trace(); ctx.clip();
    ctx.imageSmoothingQuality = 'high';
    ctx.globalAlpha = 0.8;
    ctx.drawImage(field, 0, 0, cw * COARSE * S, ch * COARSE * S);
    ctx.restore();
    // A soft red line along every zip boundary, painted onto the ground.
    trace();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(255, 59, 59, 0.22)'; ctx.lineWidth = (outlines.length > 1 ? 30 : 20) / PX_M * S; ctx.stroke();      // a soft glow
    ctx.strokeStyle = 'rgba(255, 90, 90, 0.4)'; ctx.lineWidth = (outlines.length > 1 ? 10 : 7) / PX_M * S; ctx.stroke();        // with a thin, faint core
    heat.uHeatTex.value?.dispose();
    heat.uHeatTex.value = new THREE.CanvasTexture(canvas);
    heat.uHeatTex.value.anisotropy = 4;
  }

  // ---------------------------------------------------------------- panels
  // The overview of several zips: one line per zip on the card. Clicking a line moves the camera to that zip; all zips stay on screen.
  function renderParts() {
    const el = $('zipList');
    el.hidden = !data.multi;
    if (!data.multi) return;
    el.innerHTML = data.parts.map((p) => {
      let a = 0, un = 0;
      for (let i = p.from; i < p.to; i++) { a += data.cells[i].adults; un += data.cells[i].adults * now.un[i]; }
      return `<button type="button" data-zip="${p.zip}"><span><b>${p.name}</b> ${p.zip}</span><span><b>${num(un)}</b> undiagnosed</span></button>`;
    }).join('');
    el.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => dispatchEvent(new CustomEvent('zipmap:focus', { detail: b.dataset.zip }))));
  }
  function renderCard() {
    renderParts();
    const d = now.dmN - base.dmN, du = now.unN - base.unN, changed = Math.abs(d) >= 0.5 || Math.abs(du) >= 0.5;
    const sign = (v) => (Math.round(v) >= 0 ? '+' : '−') + num(Math.abs(v));
    $('stats').innerHTML = `
      <div class="stat"><b>${num(now.dmN)}</b><span>adults estimated to have diabetes (${pct(now.dmN / now.adults)})</span></div>
      <div class="stat key"><b>${num(now.unN)}</b><span>of them likely don't know it yet</span></div>
      <div class="delta" ${changed ? '' : 'hidden'}>With your settings: ${sign(d)} with diabetes, ${sign(du)} undiagnosed.</div>`;
    $('legendLo').textContent = pct(scale[metric][5]); $('legendHi').textContent = pct(scale[metric][STEPS - 6]);
    $('legendMid').textContent = `Estimated share of adults ${metric === 'diabetes' ? 'with diabetes' : 'with undiagnosed diabetes'}`;
  }

  // The information panel for the spot you clicked. Sections stay open or closed as you click around.
  const zipAvg = (k) => {
    let sum = 0, w = 0;
    data.cells.forEach((x) => { const v = x.track && x.track[k]; if (v != null) { sum += v * x.adults; w += x.adults; } });
    return w ? sum / w : null;
  };
  function renderArea() {
    const el = $('area'), i = selected;
    el.hidden = i < 0;
    if (i < 0) return;
    const c = data.cells[i], m = now.mix[i], ref = now.ref, zipDm = now.dmN / now.adults, zipUn = now.unN / now.adults;
    const mk = metric;
    const parts = explain(i, mk); parts.pop();
    parts.sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
    const span = Math.max(0.002, ...parts.map((p) => Math.abs(p.value)));
    const rows = parts.map((p) => {
      const w = Math.abs(p.value) / span * 50, pts = p.value * 100;
      return `<div class="why"><span>${p.label}</span><i><u class="${p.value >= 0 ? 'up' : 'down'}" style="width:${w.toFixed(1)}%;${p.value >= 0 ? 'left:50%' : 'right:50%'}"></u></i><em>${Math.abs(pts) < 0.05 ? '' : pts > 0 ? '+' : '−'}${Math.abs(pts).toFixed(1)}</em></div>`;
    }).join('');
    // The tracked neighbourhood features: this spot next to the zip as a whole. Context only, not model inputs.
    const t = c.track || {};
    const show = (v, f) => (v == null ? 'n/a' : f(v));
    const share = (label, k) => `<tr><td>${label}</td><td>${show(t[k], (v) => pct(v, 0))}</td><td>${show(zipAvg(k), (v) => pct(v, 0))}</td></tr>`;
    const km = (m) => (m == null ? 'none found' : m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);
    const tracked = `<table class="facts"><tr><th></th><th>Here</th><th>${data.multi ? 'All 3 zips' : 'Zip'}</th></tr>
      ${share('Routine checkup in the past year', 'checkup')}${share('Obesity', 'obesity')}
      ${share('Households with limited English', 'lep')}${share('Households with no car', 'nocar')}
      <tr><td>Fast-food outlets within ${data.nearM} m</td><td colspan="2">${c.near.fast_food ? c.near.fast_food[0] : 'n/a'}</td></tr>
      <tr><td>Nearest health center</td><td colspan="2">${km(t.health_center && t.health_center[1])}</td></tr></table>`;
    el.innerHTML = `
      <button type="button" class="close" id="areaClose" aria-label="Close">×</button>
      <span class="label">Selected spot${c.zip ? ` · ${c.zip}` : ''}</span>
      <div class="lead">About ${num(c.adults)} adults live in this spot (${num(c.pop)} residents)</div>
      <div class="pair">
        <div><b>${pct(now.dm[i])}</b><span>estimated to have diabetes<br>≈ ${num(c.adults * now.dm[i])} people · ${data.multi ? 'all 3 zips' : 'zip'} ${pct(zipDm)}</span></div>
        <div><b>${pct(now.un[i])}</b><span>likely undiagnosed<br>≈ ${num(c.adults * now.un[i])} people · ${data.multi ? 'all 3 zips' : 'zip'} ${pct(zipUn)}</span></div>
      </div>
      <h3>Why ${mk === 'diabetes' ? 'diabetes' : 'undiagnosed diabetes'} is ${now[mk === 'diabetes' ? 'dm' : 'un'][i] >= (mk === 'diabetes' ? zipDm : zipUn) ? 'higher' : 'lower'} here than ${data.multi ? 'across the three zips' : 'in the rest of the zip'}</h3>
      <div class="sMeta">Percentage points each factor adds (red) or removes (blue)</div>
      ${rows}
      <h3>Also tracked here</h3>
      ${tracked}
      <div class="stamp">Context only; these do not change the estimate. Sources: CDC PLACES (estimates), US Census, HRSA, OpenStreetMap.</div>`;
    $('areaClose').addEventListener('click', () => select(-1));
  }
  function select(i) {
    selected = i;
    if (i >= 0) heat.uHeatSel.value.set(local[i][0], local[i][1], data.hexRadiusM * 1.15); else heat.uHeatSel.value.z = 0;
    renderArea();
    // Bring the panel into view if the open dropdowns have pushed it below the screen.
    const el = $('area');
    if (i >= 0 && el.getBoundingClientRect().top > innerHeight - 200) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // The zip-wide level of each adjustable input at the census baseline, so sliders can show real units.
  function zipLevels() {
    let a = 0, un = 0, ui = 0, wa = 0, sn = 0;
    data.cells.forEach((c) => {
      let w = 0, u = 0;
      for (let k = 0; k < WORKING_AGE; k++) { const s = c.agesex[k * 2] + c.agesex[k * 2 + 1]; w += s; u += s * c.unins[k]; }
      a += c.adults; wa += c.adults * w; ui += c.adults * u; un += c.adults * w * c.unemp; sn += c.adults * c.snap;
    });
    return { unemp: un / wa, unins: ui / wa, snap: sn / a };
  }

  const SHORT = { unemp: 'Unemployment', unins: 'Uninsured', snap: 'On food stamps' };
  // What each switch does to the zip's totals on its own, shown under its slider.
  let effectRows = [];
  function renderEffects() {
    const sign = (v) => (Math.round(v) === 0 ? 'no change in' : (v > 0 ? '+' : '−') + num(Math.abs(v)));
    for (const { input, el } of effectRows) {
      if (adjust[input] === 1) { el.textContent = 'Drag to test.'; continue; }
      const solo = run({ unemp: 1, unins: 1, snap: 1, [input]: adjust[input] });
      el.innerHTML = `Effect: <b>${sign(solo.dmN - base.dmN)}</b> people with diabetes, <b>${sign(solo.unN - base.unN)}</b> undiagnosed`;
    }
  }
  function renderSignals() {
    const levels = zipLevels(), box = $('signalList'), more = $('signalMore');
    box.innerHTML = ''; more.innerHTML = ''; effectRows = [];
    for (const s of dynamic.signals) {
      const row = document.createElement('div');
      row.className = 'signal';
      if (!s.input) {
        row.title = `${s.geography} · ${s.period} · ${s.publisher}`;
        row.innerHTML = `<div class="sHead"><span>${s.label}</span><span class="sVal">${s.display}</span></div>`;
        more.appendChild(row);
        continue;
      }
      const lvl = levels[s.input], cur = lvl * s.ratio, max = Math.max(cur, lvl) * 3 + 0.02;
      row.innerHTML = `<div class="sHead"><label><input type="checkbox"><b>${SHORT[s.input]}</b></label><span class="sVal" title="${s.geography}, ${s.period}">${s.display}</span></div>
        <div class="sSlide" hidden><input type="range" min="0" max="${max.toFixed(4)}" step="0.001" value="${cur.toFixed(4)}" title="${s.effect}"><output></output>
          <div class="sEffect"></div></div>`;
      effectRows.push({ input: s.input, el: row.querySelector('.sEffect') });
      const cb = row.querySelector('input[type=checkbox]'), range = row.querySelector('input[type=range]'), out = row.querySelector('output');
      const apply = () => {
        // Untouched slider = exactly the latest official ratio (avoids rounding from the slider's steps).
        adjust[s.input] = !cb.checked ? 1 : Math.abs(range.value - cur) < 0.0006 ? s.ratio : range.value / lvl;
        out.textContent = `${pct(+range.value)} · census ${pct(lvl)}`;
        row.querySelector('.sSlide').hidden = !cb.checked;
        refresh();
      };
      cb.addEventListener('change', apply); range.addEventListener('input', apply);
      box.appendChild(row);
    }
    const seen = new Set();
    $('signalStamp').innerHTML = 'Sources: ' + dynamic.signals.filter((s) => !seen.has(s.publisher.split(',')[0]) && seen.add(s.publisher.split(',')[0]))
      .map((s) => `<a href="${s.url}" target="_blank" rel="noopener">${s.publisher.split(',')[0]}</a>`).join(', ') + `. Fetched ${dynamic.fetched.slice(0, 10)}.`;
  }

  function renderModelNote() {
    const m = data.model.metrics, t = m.targets;
    $('modelNote').innerHTML = `
      <p>Estimates, not patient counts.</p>
      <p>A model learned from ${num(m.n_adults)} adults in the CDC's blood-test survey, applied to Census data on who lives here.</p>
      <p>Tested on people it never saw: <b>${t.diabetes.model.auc}</b> for diabetes and <b>${t.undiagnosed.model.auc}</b> for undiagnosed, against ${t.diabetes.baseline_age_sex.auc} and ${t.undiagnosed.baseline_age_sex.auc} for age and sex alone (1.0 is perfect).</p>`;
  }

  // ---------------------------------------------------------------- where should we screen?
  // Pick sites so that as many likely-undiagnosed adults as possible live within a 10-minute walk (800 m)
  // of one of them. Method: take the spot that reaches the most people, set those people aside, repeat.
  // The user can change how many sites there are and drag any pin to a spot of their own.
  const WALK_M = 800, MAX_SITES = 5;
  let sitesOn = false, sites = [], siteCount = 3, manual = null, pins = [];
  const within = (i, j) => (local[i][0] - local[j][0]) ** 2 + (local[i][1] - local[j][1]) ** 2 <= WALK_M * WALK_M;
  function bestCells(count, start = []) {
    const n = local.length, left = data.cells.map((c, i) => c.adults * now.un[i]), out = start.slice(0, count);
    for (const s of out) for (let j = 0; j < n; j++) if (within(s, j)) left[j] = 0;
    while (out.length < count) {
      let best = -1, bestSum = 0;
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let j = 0; j < n; j++) if (left[j] && within(i, j)) sum += left[j];
        if (sum > bestSum) { bestSum = sum; best = i; }
      }
      if (best < 0) break;
      for (let j = 0; j < n; j++) if (within(best, j)) left[j] = 0;
      out.push(best);
    }
    return out;
  }
  // What each site reaches. `added` counts only people no earlier site already reaches, so the total has no double counting.
  function measure(cells) {
    const n = local.length, left = data.cells.map((c, i) => c.adults * now.un[i]);
    return cells.map((cell) => {
      const s = { cell, added: 0, adults: 0, un: 0, dm: 0, nocar: 0, lep: 0, nonet: 0, w: 0 };
      for (let j = 0; j < n; j++) {
        if (!within(cell, j)) continue;
        const c = data.cells[j], t = c.track;
        s.added += left[j]; left[j] = 0;
        s.adults += c.adults; s.un += c.adults * now.un[j]; s.dm += c.adults * now.dm[j];
        if (t && t.nocar != null) { s.nocar += t.nocar * c.adults; s.lep += (t.lep || 0) * c.adults; s.nonet += (t.nonet || 0) * c.adults; s.w += c.adults; }
      }
      s.z = groundAt(data.cells[cell].lat, data.cells[cell].lng, 0);
      return s;
    });
  }
  let dragging = -1;
  function makePin(k) {
    const pin = document.createElement('div');
    pin.className = 'pin'; pin.textContent = k + 1; pin.title = 'Drag to move this site. Click for its screening plan.';
    let moved = false, queued = null;
    pin.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); try { pin.setPointerCapture(e.pointerId); } catch {} dragging = k; moved = false; pin.classList.add('drag'); });
    pin.addEventListener('pointermove', (e) => {
      if (dragging !== k) return;
      if (queued) { queued = e; return; }
      queued = e;
      requestAnimationFrame(() => {
        const ev = queued; queued = null;
        const i = pick(ev);
        if (dragging !== k || i < 0 || i === sites[k].cell) return;
        moved = true; manual = sites.map((s) => s.cell); manual[k] = i; renderSites();
      });
    });
    const end = () => { if (dragging !== k) return; dragging = -1; pin.classList.remove('drag'); if (!moved) openPlan(k); };
    pin.addEventListener('pointerup', end); pin.addEventListener('pointercancel', end);
    $('pins').appendChild(pin);
    return pin;
  }
  const dist = (m) => (m == null ? 'none nearby' : m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);
  function renderSites() {
    const el = $('sitesBody');
    heat.uSites.value.forEach((v) => { v.z = 0; });
    if (!el) return;
    if (!sitesOn || !local) { pins.forEach((p) => p.remove()); pins = []; el.innerHTML = ''; return; }
    if (manual) manual = bestCells(siteCount, manual);       // keep the user's spots; fill or trim to the chosen number
    sites = measure(manual || bestCells(siteCount));
    while (pins.length > sites.length) pins.pop().remove();
    while (pins.length < sites.length) pins.push(makePin(pins.length));
    sites.forEach((s, k) => { heat.uSites.value[k].set(local[s.cell][0], local[s.cell][1], WALK_M); s.pin = pins[k]; });
    const reached = sites.reduce((t, s) => t + s.added, 0);
    el.innerHTML = `
      <div class="reach"><b>${num(reached)}</b> <span>of ${num(now.unN)} undiagnosed within a 10-minute walk</span></div>
      <div class="meter"><i style="width:${(reached / now.unN * 100).toFixed(1)}%"></i></div>
      <div class="tools"><span>Sites</span><span class="step"><button type="button" data-d="-1" ${siteCount <= 1 ? 'disabled' : ''} aria-label="Fewer sites">−</button><b>${siteCount}</b><button type="button" data-d="1" ${siteCount >= MAX_SITES ? 'disabled' : ''} aria-label="More sites">+</button></span>
        <button type="button" class="link" id="sitesReset" ${manual ? '' : 'hidden'}>Reset</button></div>
`;
    el.querySelectorAll('.step button').forEach((b) => b.addEventListener('click', () => { siteCount = clamp(siteCount + +b.dataset.d, 1, MAX_SITES); renderSites(); }));
    $('sitesReset').addEventListener('click', () => { manual = null; renderSites(); });
  }

  // The one-page screening plan for a site: who is nearby, what a screening day should expect, what gets in the way.
  function openPlan(k) {
    const s = sites[k], c = data.cells[s.cell], ctx = data.context, per100 = s.un / s.adults * 100, zip100 = now.unN / now.adults * 100;
    let hc = null;
    for (const h of (ctx && ctx.health_centers) || []) {
      const m = Math.hypot((h.lat - c.lat) * 111320, (h.lng - c.lng) * 111320 * Math.cos(rad(c.lat)));
      if (!hc || m < hc.m) hc = { ...h, m };
    }
    let mark = null;                      // the nearest named place, so the plan says where the site is in words
    for (const p of data.places || []) {
      if (!p.name) continue;
      const m = Math.hypot((p.lat - c.lat) * 111320, (p.lng - c.lng) * 111320 * Math.cos(rad(c.lat)));
      if (m <= 1000 && (!mark || m < mark.m)) mark = { ...p, m };
    }
    const bars = [['nocar', 'Households with no car'], ['lep', 'Households with limited English'], ['nonet', 'Households with no internet']]
      .map(([key, label]) => ({ key, label, here: s.w ? s[key] / s.w : null, zip: zipAvg(key) }));
    const tips = { nocar: 'Choose a place people can reach on foot or by bus.', lep: 'Bring interpreters and translated flyers.', nonet: 'Advertise by flyer, mail and phone, not only online.' };
    const todo = bars.filter((b) => b.here != null && b.here >= 0.1).map((b) => `<li><b>${pct(b.here, 0)}</b> of ${b.label[0].toLowerCase() + b.label.slice(1)}. ${tips[b.key]}</li>`);
    $('plan').innerHTML = `<div class="sheet">
      <div class="sheetHead"><span class="num">${k + 1}</span><div><span class="label">Screening plan</span><h2>Site ${k + 1} · ${data.name} ${zip}</h2></div>
        <button type="button" class="close" id="planClose" aria-label="Close">×</button></div>
      <div class="hero3">
        <div><b>${num(s.adults)}</b><span>adults live within a 10-minute walk</span></div>
        <div><b>${num(s.un)}</b><span>of them likely have diabetes and don't know it</span></div>
        <div class="key"><b>${per100.toFixed(1)}</b><span>new cases expected per 100 adults screened<br>zip average ${zip100.toFixed(1)}${per100 >= zip100 * 1.15 ? ` · ${(per100 / zip100).toFixed(1)}× the yield` : ''}</span></div>
      </div>
      <h3>What gets in the way here</h3>
      <table class="facts"><tr><th></th><th>Near this site</th><th>Zip</th></tr>
        ${bars.map((b) => `<tr><td>${b.label}</td><td>${b.here == null ? 'n/a' : pct(b.here, 0)}</td><td>${b.zip == null ? 'n/a' : pct(b.zip, 0)}</td></tr>`).join('')}</table>
      <h3>Plan for</h3>
      <ul>${todo.length ? todo.join('') : '<li>No barrier here is above 10% of households.</li>'}</ul>
      <h3>Where to send people who test positive</h3>
      <p>${hc ? `<b>${hc.name}</b>, ${hc.address} · ${dist(hc.m)} from this site. The nearest federally funded health center.` : 'No federally funded health center site was found in this zip.'}</p>
      <p class="where">Site location: ${mark ? `about ${dist(mark.m)} from <b>${mark.name}</b> (${(KIND_LABEL[mark.kind] || mark.kind).toLowerCase()}) · ` : ''}<a href="https://www.google.com/maps?q=${c.lat},${c.lng}" target="_blank" rel="noopener">${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}</a></p>
      <div class="stamp">Estimates, not patient counts. Assumes the people who come resemble the adults who live nearby. Sources: CDC, US Census, HRSA.</div>
      <div class="sheetFoot"><button type="button" class="btn" id="planPrint">Print this plan</button></div></div>`;
    $('plan').hidden = false;
    $('planClose').addEventListener('click', closePlan);
    $('planPrint').addEventListener('click', () => window.print());
  }
  function closePlan() { $('plan').hidden = true; }
  $('plan').addEventListener('click', (e) => { if (e.target === $('plan')) closePlan(); });
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('plan').hidden) { closePlan(); e.stopImmediatePropagation(); } }, true);   // Escape closes the plan first, not the zip

  // In the overview, a name tag floats over each zip so the three areas are easy to tell apart.
  let tags = [];
  function renderTags() {
    tags.forEach((t) => t.el.remove()); tags = [];
    if (!data || !data.multi || !local) return;
    for (const p of data.parts) {
      let x = 0, y = 0, w = 0;
      for (let i = p.from; i < p.to; i++) { x += local[i][0] * data.cells[i].adults; y += local[i][1] * data.cells[i].adults; w += data.cells[i].adults; }
      const el = document.createElement('button');
      el.type = 'button'; el.className = 'zipTag'; el.textContent = p.zip; el.title = `Zoom to ${p.zip}`;
      el.addEventListener('click', () => dispatchEvent(new CustomEvent('zipmap:focus', { detail: p.zip })));
      $('pins').appendChild(el);
      tags.push({ el, x: x / w, y: y / w });
    }
  }
  // Keep the numbered pins over their sites as the camera moves.
  const pinPos = new THREE.Vector3();
  (function trackPins() {
    requestAnimationFrame(trackPins);
    for (const t of tags) {
      pinPos.set(t.x, t.y, 250).applyMatrix4(frame).project(camera);
      const vis = pinPos.z < 1 && Math.abs(pinPos.x) < 1.1 && Math.abs(pinPos.y) < 1.1;
      t.el.style.display = vis ? '' : 'none';
      if (vis) t.el.style.transform = `translate(-50%, -50%) translate(${((pinPos.x + 1) / 2 * innerWidth).toFixed(1)}px, ${((1 - pinPos.y) / 2 * innerHeight).toFixed(1)}px)`;
    }
    if (!sitesOn || !local) return;
    for (const s of sites) {
      if (!s.pin) continue;
      pinPos.set(local[s.cell][0], local[s.cell][1], s.z + 60).applyMatrix4(frame).project(camera);
      const vis = pinPos.z < 1 && Math.abs(pinPos.x) < 1.1 && Math.abs(pinPos.y) < 1.1;
      s.pin.style.display = vis ? '' : 'none';
      if (vis) s.pin.style.transform = `translate(${((pinPos.x + 1) / 2 * innerWidth).toFixed(1)}px, ${((1 - pinPos.y) / 2 * innerHeight).toFixed(1)}px)`;
    }
  })();
  // The screening-site picker is switched off in the page for now (the team took it out of the demo). To bring it
  // back, add this to the pane in index.html:  <input type="checkbox" id="sitesToggle"> and <div id="sitesBody"></div>
  $('sitesToggle')?.addEventListener('change', () => { sitesOn = $('sitesToggle').checked; renderSites(); });

  // ---------------------------------------------------------------- the opening headline
  // When the map lands, one number counts up before the panels appear. Any click skips it.
  let introTimer = 0;
  function endIntro() {
    clearTimeout(introTimer); removeEventListener('pointerdown', endIntro, true);
    $('hero').classList.add('gone'); document.body.classList.remove('intro');
  }
  function intro() {
    const el = $('hero'), target = base.unN, start = performance.now();
    $('heroText').textContent = `adults in ${data.multi ? 'these three zip codes' : `${data.name} ${zip}`} likely have diabetes and don't know it`;
    document.body.classList.add('intro'); el.hidden = false; el.classList.remove('gone');
    (function tick(t) {
      const k = Math.min(1, (t - start) / 1600);
      $('heroNum').textContent = num(target * (1 - (1 - k) ** 3));
      if (k < 1 && document.body.classList.contains('intro')) requestAnimationFrame(tick); else $('heroNum').textContent = num(target);
    })(start);
    introTimer = setTimeout(endIntro, 4600);
    addEventListener('pointerdown', endIntro, true);
  }

  function refresh() {
    now = run(adjust);
    paint(); renderCard(); renderSites();
    renderArea(); renderEffects();
  }

  // ---------------------------------------------------------------- hover: which cell is under the pointer?
  let queued = null;
  picker.firstHitOnly = true;
  function pick(e) {
    if (!local || heat.uHeatOn.value < 0.99) return -1;
    mouse.set(e.clientX / innerWidth * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    picker.setFromCamera(mouse, camera);
    picker.far = 1e6;
    const hit = picker.intersectObject(getTiles().group, true)[0];
    if (!hit) return -1;
    const p = hit.point.applyMatrix4(heat.uHeatMat.value);
    let best = -1, bd = (data.hexRadiusM * 1.05) ** 2;
    local.forEach(([x, y], i) => { const d = (x - p.x) ** 2 + (y - p.y) ** 2; if (d < bd) { bd = d; best = i; } });
    return best;
  }
  function setHover(i) {
    if (i === hover) return;
    hover = i; onHoverChange?.(i >= 0);
    renderer.domElement.style.cursor = i >= 0 ? 'pointer' : '';
    if (i >= 0) heat.uHeatHover.value.set(local[i][0], local[i][1], data.hexRadiusM); else heat.uHeatHover.value.z = 0;
  }
  renderer.domElement.addEventListener('pointermove', (e) => {
    if (e.buttons !== 0 || queued) { if (queued) queued = e; return; }
    queued = e;
    requestAnimationFrame(() => { const ev = queued; queued = null; setHover(pick(ev)); });   // at most once per frame
  });
  renderer.domElement.addEventListener('pointerleave', () => setHover(-1));
  // A click (press and release without dragging) opens the panel for that spot; clicking empty ground closes it.
  let down = null;
  renderer.domElement.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (down && e.button === 0 && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5 && local) {
      const i = pick(e);
      select(i);
    }
    down = null;
  });

  const choose = (group, attr, set) => {
    for (const b of document.querySelectorAll(`#${group} button`)) b.addEventListener('click', () => {
      set(b.dataset[attr]);
      document.querySelectorAll(`#${group} button`).forEach((x) => x.classList.toggle('on', x === b));
      paint(); renderCard();
      renderArea();
    });
  };
  choose('metric', 'metric', (v) => { metric = v; });

  // ---------------------------------------------------------------- public
  return {
    /** Fetch a zip's layer ahead of the flight. Returns false if this zip has none. */
    async load(code) {
      if (zip === code && data) return true;
      const [d, dyn] = await Promise.all([
        fetch(`./data/${code}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`./data/dynamic-${code}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (!d) return false;
      data = d; dynamic = dyn || { signals: [], fetched: '' }; zip = code;
      adjust = { unemp: 1, unins: 1, snap: 1 }; manual = null; siteCount = 3;
      base = run(adjust); now = base; scale = null;
      return true;
    },
    /** Fetch several zips and treat them as one picture (the three-zip overview). Returns false if any is missing. */
    async loadMany(codes) {
      const get = (u) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const [all, dyns] = await Promise.all([Promise.all(codes.map((c) => get(`./data/${c}.json`))), Promise.all(codes.map((c) => get(`./data/dynamic-${c}.json`)))]);
      if (all.some((d) => !d)) return false;
      const cells = [], parts = [];
      all.forEach((d, k) => { parts.push({ zip: codes[k], name: d.name, from: cells.length, to: cells.length + d.cells.length }); d.cells.forEach((c) => cells.push({ ...c, zip: codes[k] })); });
      const mean = (k) => all.reduce((t, d) => t + d.center[k], 0) / all.length;
      data = { ...all[0], multi: true, cells, parts, center: [mean(0), mean(1)], context: null, places: [] };
      // The live figures for the zips together. City and county figures are the same file to file, so they are used
      // as they are; the two figures published per zip (Medi-Cal, food stores) are added up; the air reading is the
      // most recently fetched one. If the zips disagree on a city or county figure, that switch is left out.
      dynamic = { signals: [], fetched: '' };
      if (dyns.every((d) => d && d.signals)) {
        const latest = dyns.reduce((a, b) => (b.fetched > a.fetched ? b : a));
        const of = (d, id) => d.signals.find((x) => x.id === id);
        dynamic.fetched = latest.fetched;
        for (const s of dyns[0].signals) {
          const each = dyns.map((d) => of(d, s.id));
          if (each.some((x) => !x)) continue;
          const where = `Zips ${codes.join(', ')}`;
          if (s.id === 'medi_cal') {
            const n = each.reduce((t, x) => t + x.value, 0);
            dynamic.signals.push({ ...s, value: n, display: `${num(n)} on Medi-Cal`, geography: where });
          } else if (s.id === 'food_stores') {
            const count = (...kinds) => each.reduce((t, x) => t + kinds.reduce((u, k) => u + (x.value[k] || 0), 0), 0);
            dynamic.signals.push({ ...s, display: `${count('Convenience Store')} convenience, ${count('Supermarket', 'Super Store')} supermarkets`, geography: where });
          } else if (s.id === 'pm25') dynamic.signals.push(of(latest, 'pm25'));
          else if (each.every((x) => x.value === s.value && x.ratio === s.ratio)) dynamic.signals.push(s);
        }
      }
      zip = codes.join('+');
      adjust = { unemp: 1, unins: 1, snap: 1 }; manual = null;
      base = run(adjust); now = base; scale = null;
      return true;
    },
    /** Fade the colours in (call once the camera has arrived). `ring` is one zip outline as [lng, lat] points, or a list of outlines. */
    show(ring) {
      document.body.classList.toggle('multi', !!data.multi);
      $('paneSub').textContent = data.multi ? 'Latest official figures, for all three zips.' : 'Latest official figures, for the whole zip.';
      attach(); place(typeof ring[0][0] === 'number' ? [ring] : ring); paint(); renderCard(); renderSignals(); renderModelNote(); renderSites(); renderTags(); intro();
      document.body.classList.add('hasLayer');
      const start = performance.now();
      shown = true;
      (function fade(t) {
        const k = Math.min(1, (t - start) / 1400);
        heat.uHeatOn.value = 1 - (1 - k) ** 3;
        if (k < 1 && shown) requestAnimationFrame(fade);
      })(start);
    },
    hide() {
      shown = false; hover = -1; selected = -1; local = null; renderTags();
      heat.uHeatOn.value = 0; heat.uHeatHover.value.z = 0; heat.uHeatSel.value.z = 0;
      sitesOn = false; if ($('sitesToggle')) $('sitesToggle').checked = false; renderSites(); closePlan(); endIntro();
      $('area').hidden = true; document.body.classList.remove('hasLayer', 'multi');
    },
    get results() { return now && { adults: now.adults, diabetes: now.dmN, undiagnosed: now.unN }; },
  };
}
