/* Alameda County by zip code: type a zip, glide down into Google's photorealistic 3D city,
   with a glowing border around that zip code.

   Smoothness: before every flight, the destination is loaded out of sight (a second, invisible
   camera already "looking" at it), so the glide never waits on downloads.
   3D city: Google Photorealistic 3D Tiles via Cesium ion (asset 2275207), streamed live.
   Zip shapes: US Census Bureau 2020 ZIP Code Tabulation Areas (zips.json). */
import * as THREE from 'three';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { TilesRenderer, WGS84_ELLIPSOID } from '3d-tiles-renderer/three';
import { createLayer } from './layer.js';
import { CesiumIonAuthPlugin, GLTFExtensionsPlugin, TilesFadePlugin, TileCompressionPlugin } from '3d-tiles-renderer/three/plugins';

const $ = (id) => document.getElementById(id);
const rad = THREE.MathUtils.degToRad;
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);   // gentle start and stop
const lerp = (a, b, t) => a + (b - a) * t;
const lerpAngle = (a, b, t) => a + (((b - a + 540) % 360) - 180) * t;      // the short way round

const CITY = { lat: 37.705, lng: -122.03, dist: 62000, heading: 330, pitch: 50 };   // the whole-county view
const FLIGHT_MS = 2400;
const BORDER = 0xff3b3b;

// ------------------------------------------------------------------ scene
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.setClearColor(0x9cc0ee);
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.add(new THREE.AmbientLight(0xffffff, 1.2));
const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 10, 2e6);
const scout = camera.clone();   // invisible camera that loads the destination ahead of time

let tiles, controls;
let view = { ...CITY, alt: 0 };   // where the camera is, as "looking at a point from a distance"
let flight = null;                // the glide in progress
let orbiting = true;              // slow turn around the current place until you grab the map
let borders = [];                 // the glowing walls: one for the current zip, or one per zip in the overview
let current = null;               // the zip being shown
let zips = new Map();
let layer = null;                 // the diabetes heat map (layer.js)
let hoverHold = false;            // pause the slow turn while the pointer rests on a column

// ------------------------------------------------------------------ camera
// Place the camera looking at (lat, lng) from `dist` metres away, facing `heading`
// (degrees clockwise from north), tilted `pitch` degrees from straight down.
function aim(cam, v) {
  const enu = WGS84_ELLIPSOID.getEastNorthUpFrame(rad(v.lat), rad(v.lng), v.alt || 0, new THREE.Matrix4())
    .premultiply(tiles.group.matrixWorld);
  const p = rad(v.pitch), h = rad(v.heading);
  const horiz = v.dist * Math.sin(p), up = v.dist * Math.cos(p);
  cam.position.set(-Math.sin(h) * horiz, -Math.cos(h) * horiz, up).applyMatrix4(enu);
  cam.up.set(0, 0, 1).transformDirection(enu);
  cam.lookAt(new THREE.Vector3().setFromMatrixPosition(enu));
  cam.near = Math.max(5, v.dist * 0.01);
  cam.far = v.dist * 40 + 2e5;
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld();
}

// ------------------------------------------------------------------ zips
function zipInfo(f) {
  const ring = f.geometry.type === 'Polygon' ? f.geometry.coordinates[0]
    : f.geometry.coordinates.reduce((a, p) => (p[0].length > a.length ? p[0] : a), []);
  // Centre: average of the outline points, weighted by edge length (steady for odd shapes).
  let sx = 0, sy = 0, sw = 0;
  for (let i = 1; i < ring.length; i++) {
    const [x0, y0] = ring[i - 1], [x1, y1] = ring[i];
    const w = Math.hypot(x1 - x0, y1 - y0);
    sx += (x0 + x1) / 2 * w; sy += (y0 + y1) / 2 * w; sw += w;
  }
  const lng = sx / sw, lat = sy / sw;
  const mx = 111320 * Math.cos(rad(lat)), my = 110540;
  let radius = 0;
  for (const [x, y] of ring) radius = Math.max(radius, Math.hypot((x - lng) * mx, (y - lat) * my));
  return { ...f.properties, ring, lat, lng, radius };
}

// The view that frames a zip nicely: far enough to see all of it, tilted for depth.
function viewFor(z) {
  const fit = z.radius / Math.tan(rad(camera.fov / 2)) / Math.min(1, camera.aspect * 0.9);
  return { lat: z.lat, lng: z.lng, alt: 0, dist: Math.max(900, fit * 1.05), heading: view.heading + 25, pitch: z.radius > 6000 ? 45 : 50 };
}

// ------------------------------------------------------------------ border
// A glowing wall that follows the ground along the zip's outline, rising when you arrive.
const wallMaterial = new THREE.ShaderMaterial({
  uniforms: { uColor: { value: new THREE.Color(BORDER) }, uGrow: { value: 0 }, uTime: { value: 0 } },
  vertexShader: /* glsl */`
    attribute float vUp; attribute float vAlong;
    varying float fUp; varying float fAlong;
    void main() { fUp = vUp; fAlong = vAlong; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */`
    uniform vec3 uColor; uniform float uGrow; uniform float uTime;
    varying float fUp; varying float fAlong;
    void main() {
      float h = fUp / max(uGrow, 0.001);
      if (h > 1.0) discard;                                    // the wall rises as uGrow goes 0 -> 1
      float fade = pow(1.0 - h, 1.6);                          // bright at the ground, fading upward
      float base = smoothstep(0.08, 0.0, h) * 0.9;             // extra-bright line where it meets the ground
      float shimmer = 0.85 + 0.15 * sin(fAlong * 0.02 - uTime * 2.0);
      gl_FragColor = vec4(uColor, (fade * 0.55 + base * 0.45) * shimmer);
    }`,
  transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
});

const raycaster = new THREE.Raycaster();
raycaster.firstHitOnly = true;

// Height of the 3D city's surface (roofs, hills, ground) right under a point, by looking straight down.
function groundAt(lat, lng, fallback) {
  const g = tiles.group.matrixWorld;
  const top = WGS84_ELLIPSOID.getCartographicToPosition(rad(lat), rad(lng), 1500, new THREE.Vector3()).applyMatrix4(g);
  const low = WGS84_ELLIPSOID.getCartographicToPosition(rad(lat), rad(lng), -200, new THREE.Vector3()).applyMatrix4(g);
  raycaster.set(top, low.sub(top).normalize());
  raycaster.far = 1800;
  const hit = raycaster.intersectObject(tiles.group, true)[0];
  if (!hit) return fallback;
  return WGS84_ELLIPSOID.getPositionToCartographic(hit.point.clone().applyMatrix4(g.clone().invert()), {}).height;
}

function clearBorders() {
  for (const b of borders) { scene.remove(b); b.geometry.dispose(); }
  borders = [];
}
function buildBorder(z, keep = false, tall = 1) {
  if (!keep) clearBorders();
  // Even spacing (~25 m, wider for very large zips) so the wall hugs hills instead of cutting through them.
  const pts = [];
  const mx = 111320 * Math.cos(rad(z.lat)), my = 110540;
  let perimeter = 0;
  for (let i = 1; i < z.ring.length; i++) perimeter += Math.hypot((z.ring[i][0] - z.ring[i - 1][0]) * mx, (z.ring[i][1] - z.ring[i - 1][1]) * my);
  const spacing = Math.max(25, perimeter / 1500);
  for (let i = 1; i < z.ring.length; i++) {
    const [x0, y0] = z.ring[i - 1], [x1, y1] = z.ring[i];
    const n = Math.max(1, Math.ceil(Math.hypot((x1 - x0) * mx, (y1 - y0) * my) / spacing));
    for (let k = 0; k < n; k++) pts.push([lerp(x0, x1, k / n), lerp(y0, y1, k / n)]);
  }
  pts.push(pts[0]);
  // Ground height along the outline. Points over water or not yet loaded borrow their neighbour's.
  let last = 0;
  const heights = pts.map(([x, y]) => (last = groundAt(y, x, last)));
  // Skip roof-top spikes: use the lower of each point and its neighbours, so the wall sits on the street.
  const ground = heights.map((h, i) => Math.min(h, heights[Math.max(0, i - 1)], heights[Math.min(heights.length - 1, i + 1)]));

  const wallHeight = Math.min(2000, Math.max(90, z.radius * 0.09)) * tall;   // taller for big rural zips seen from far away
  const g = tiles.group.matrixWorld;
  const origin = WGS84_ELLIPSOID.getCartographicToPosition(rad(z.lat), rad(z.lng), 0, new THREE.Vector3()).applyMatrix4(g);
  const pos = [], up = [], along = [], index = [];
  let dist = 0;
  pts.forEach(([x, y], i) => {
    if (i) dist += Math.hypot((x - pts[i - 1][0]) * mx, (y - pts[i - 1][1]) * my);
    for (const [h, u] of [[ground[i] - 8, 0], [ground[i] + wallHeight, 1]]) {
      const p = WGS84_ELLIPSOID.getCartographicToPosition(rad(y), rad(x), h, new THREE.Vector3()).applyMatrix4(g).sub(origin);
      pos.push(p.x, p.y, p.z); up.push(u); along.push(dist);
    }
    if (i) { const a = (i - 1) * 2; index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));   // relative to the zip centre: no jitter
  geo.setAttribute('vUp', new THREE.Float32BufferAttribute(up, 1));
  geo.setAttribute('vAlong', new THREE.Float32BufferAttribute(along, 1));
  geo.setIndex(index);
  const border = new THREE.Mesh(geo, wallMaterial);
  border.position.copy(origin);
  border.frustumCulled = false;
  border.renderOrder = 10;
  scene.add(border);
  borders.push(border);
  wallMaterial.uniforms.uGrow.value = 0;
}

// ------------------------------------------------------------------ preloading
// Load everything the camera will see at `v` before going there.
function preload(v, onProgress) {
  aim(scout, v);
  tiles.setCamera(scout);
  tiles.setResolutionFromRenderer(scout, renderer);
  return new Promise((done) => {
    const started = performance.now();
    let calm = 0;
    (function check() {
      const p = tiles.loadProgress;
      onProgress?.(p);
      calm = p >= 1 ? calm + 1 : 0;
      // Finished (and stayed finished for a moment), or waited long enough: go anyway.
      if (calm > 2 || performance.now() - started > 5000) return done();
      setTimeout(check, 120);
    })();
  });
}
const stopScouting = () => tiles.deleteCamera(scout);

// ------------------------------------------------------------------ flights
function fly(to, ms = FLIGHT_MS) {
  return new Promise((done) => {
    const from = { ...view };
    // Gain a little height mid-way when travelling across town, like a real camera move.
    const apart = Math.hypot((to.lng - from.lng) * 88000, (to.lat - from.lat) * 111000);
    const hop = Math.min(1.2, apart / (from.dist + to.dist));
    flight = { from, to, start: performance.now(), ms, hop, done };
    orbiting = false;
    controls.enabled = false;
  });
}

function stepFlight(now) {
  const f = flight;
  const t = Math.min(1, (now - f.start) / f.ms), e = ease(t);
  view = {
    lat: lerp(f.from.lat, f.to.lat, e), lng: lerp(f.from.lng, f.to.lng, e), alt: lerp(f.from.alt || 0, f.to.alt || 0, e),
    dist: Math.exp(lerp(Math.log(f.from.dist), Math.log(f.to.dist), e)) * (1 + f.hop * Math.sin(Math.PI * e)),
    heading: lerpAngle(f.from.heading, f.to.heading, e),
    pitch: lerp(f.from.pitch, f.to.pitch, e) - 12 * f.hop * Math.sin(Math.PI * e),
  };
  if (t >= 1) { flight = null; f.done(); }
}

let busyToken = 0;
async function showZip(code) {
  const z = zips.get(code);
  if (!z) return false;
  const my = ++busyToken;
  $('zip').value = code;
  $('card').classList.add('out');
  $('go').disabled = true;
  wallMaterial.uniforms.uGrow.value = 0;
  layer.hide();
  const target = viewFor(z);
  $('busy').hidden = false;
  const [hasLayer] = await Promise.all([      // fetch the zip's diabetes layer while the 3D view loads
    z.layer ? layer.load(code) : false,
    preload(target, (p) => { $('busy').textContent = `Loading ${code}… ${Math.round(p * 100)}%`; }),
  ]);
  if (my !== busyToken) return true;
  $('busy').hidden = true;
  current = z;
  buildBorder(z);
  history.replaceState(null, '', '#' + code);
  await fly(target);
  if (my !== busyToken) return true;
  stopScouting();
  $('cardZip').textContent = z.zip;
  $('cardName').textContent = z.name;
  $('cardMeta').textContent = `${z.landKm2.toFixed(1)} km² of land · Alameda County, CA`;
  $('card').classList.remove('out');
  $('go').disabled = false;
  growBorder();
  $('noLayer').hidden = !!hasLayer;
  if (!hasLayer) $('noLayer').textContent = `Diabetes estimates are ready for ${[...zips.values()].filter((x) => x.layer).map((x) => x.zip).join(', ')} in this demo.`;
  if (hasLayer) layer.show(z.ring);
  orbiting = true;
  return true;
}

// The overview: the three demo zips on screen together, each with its own border and one shared colour scale.
const DEMO_ZIPS = ['94541', '94544', '94545'];     // three Hayward zips that touch each other
async function showMany(codes = DEMO_ZIPS) {
  const zs = codes.map((c) => zips.get(c)).filter((z) => z && z.layer);
  if (zs.length < 2) return false;
  const my = ++busyToken;
  $('zip').value = '';
  $('card').classList.add('out');
  $('go').disabled = true;
  wallMaterial.uniforms.uGrow.value = 0;
  layer.hide();
  // Frame all of them: centre on the middle and reach the furthest outline point.
  const lat = zs.reduce((t, z) => t + z.lat, 0) / zs.length, lng = zs.reduce((t, z) => t + z.lng, 0) / zs.length;
  const mx = 111320 * Math.cos(rad(lat)), my2 = 110540;
  let radius = 0;
  for (const z of zs) for (const [x, y] of z.ring) radius = Math.max(radius, Math.hypot((x - lng) * mx, (y - lat) * my2));
  const target = { ...viewFor({ lat, lng, radius: radius * 0.85 }), heading: 55, pitch: 48 };
  $('busy').hidden = false;
  const [ok] = await Promise.all([
    layer.loadMany(zs.map((z) => z.zip)),
    preload(target, (p) => { $('busy').textContent = `Loading… ${Math.round(p * 100)}%`; }),
  ]);
  if (my !== busyToken) return true;
  $('busy').hidden = true;
  if (!ok) { $('go').disabled = false; return false; }
  current = { zip: 'demo', multi: true };
  clearBorders();
  history.replaceState(null, '', '#demo');
  await fly(target);
  if (my !== busyToken) return true;
  stopScouting();
  zs.forEach((z) => buildBorder(z, true, 0.4));      // low walls, so they mark each zip without hiding the colours behind them
  $('cardZip').textContent = '3 ZIPS';
  $('cardName').textContent = 'Three zip codes';
  $('cardMeta').textContent = [...new Set(zs.map((z) => z.name.split(' · ')[0]))].join(' · ') + ' · Alameda County, CA';
  $('card').classList.remove('out');
  $('go').disabled = false;
  growBorder();
  $('noLayer').hidden = true;
  layer.show(zs.map((z) => z.ring));
  orbiting = false;
  return true;
}

function growBorder() {
  const start = performance.now();
  (function rise(now) {
    const t = Math.min(1, (now - start) / 700);
    wallMaterial.uniforms.uGrow.value = ease(t);
    if (t < 1) requestAnimationFrame(rise);
  })(start);
}

async function showCity() {
  const my = ++busyToken;
  $('card').classList.add('out');
  wallMaterial.uniforms.uGrow.value = 0;
  layer.hide();
  current = null;
  $('zip').value = '';
  history.replaceState(null, '', location.pathname);
  await fly({ ...CITY, alt: 0, heading: view.heading - 20 }, 1900);
  if (my === busyToken) { orbiting = true; $('go').disabled = false; }
}

// ------------------------------------------------------------------ loop
let last = performance.now();
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  if (flight) stepFlight(now);
  else if (orbiting && !hoverHold) view.heading = (view.heading + dt * (current ? 2.2 : 1.2)) % 360;   // slow turn
  aim(camera, view);
  camera.updateMatrixWorld();
  wallMaterial.uniforms.uTime.value = now / 1000;
  tiles.setCamera(camera);
  tiles.setResolutionFromRenderer(camera, renderer);
  tiles.update();
  renderer.render(scene, camera);
  showCredits();
}

// ------------------------------------------------------------------ looking around
// Simple, predictable controls that all act on the place you are looking at:
//   drag               turn (left/right) and tilt (up/down), all the way round
//   right-drag or shift-drag   slide the map
//   scroll or pinch    zoom
//   arrow keys         turn and tilt;  + and -  zoom
const clampNum = (v, a, b) => Math.min(b, Math.max(a, v));
function grab() { orbiting = false; $('hint').classList.add('seen'); }
function turn(dHeading, dPitch) {
  view.heading = (view.heading + dHeading + 360) % 360;
  view.pitch = clampNum(view.pitch + dPitch, 0, 85);        // 0 = straight down, 85 = almost level with the horizon
}
function zoom(factor) { view.dist = clampNum(view.dist * factor, 150, 250000); }
function slide(dx, dy) {                                      // pixels dragged -> metres on the ground
  const mpp = view.dist * 2 * Math.tan(rad(camera.fov / 2)) / innerHeight, h = rad(view.heading);
  const right = -dx * mpp, ahead = dy * mpp / Math.max(0.35, Math.cos(rad(view.pitch)));
  view.lng += (Math.cos(h) * right + Math.sin(h) * ahead) / (111320 * Math.cos(rad(view.lat)));
  view.lat += (-Math.sin(h) * right + Math.cos(h) * ahead) / 110540;
}
let drag = null;
const el = renderer.domElement;
el.addEventListener('contextmenu', (e) => e.preventDefault());
el.addEventListener('pointerdown', (e) => {
  if (flight) return;
  grab();
  drag = { x: e.clientX, y: e.clientY, slide: e.button === 2 || e.shiftKey };
  el.setPointerCapture(e.pointerId);
});
el.addEventListener('pointermove', (e) => {
  if (!drag || flight) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  drag.x = e.clientX; drag.y = e.clientY;
  if (drag.slide) slide(dx, dy); else turn(-dx * 0.3, -dy * 0.25);
});
for (const type of ['pointerup', 'pointercancel']) el.addEventListener(type, () => { drag = null; });
el.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (flight) return;
  grab();
  // Trackpad pinches arrive as many tiny steps (with ctrlKey set), so they get a bigger boost.
  zoom(Math.exp(e.deltaY * (e.ctrlKey ? 0.012 : 0.0018)));
}, { passive: false });
// A trackpad pinch over a panel or a pin would magnify the whole page and push the panels off screen.
// Send it to the map instead, so pinching always zooms the map.
addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  if (window.visualViewport && visualViewport.scale > 1.01) {     // the page is already magnified: only allow pinching back out
    e.stopPropagation();
    if (e.deltaY <= 0) e.preventDefault();
    return;
  }
  if (e.target === el) return;
  e.preventDefault();
  if (!flight) { grab(); zoom(Math.exp(e.deltaY * 0.012)); }
}, { passive: false, capture: true });
for (const type of ['gesturestart', 'gesturechange']) addEventListener(type, (e) => e.preventDefault());   // the same, for Safari
addEventListener('keydown', (e) => {
  if (flight || e.target.tagName === 'INPUT') return;
  const act = { ArrowLeft: () => turn(-6, 0), ArrowRight: () => turn(6, 0), ArrowUp: () => turn(0, 4), ArrowDown: () => turn(0, -4),
    '+': () => zoom(0.85), '=': () => zoom(0.85), '-': () => zoom(1 / 0.85) }[e.key];
  if (act) { e.preventDefault(); grab(); act(); }
});

let lastCredits = '';
function showCredits() {
  const parts = [];
  for (const a of tiles.getAttributions()) {
    if (a.type === 'string') parts.push(a.value);
    else if (a.type === 'html') parts.push(new DOMParser().parseFromString(a.value, 'text/html').body.textContent);
  }
  const text = [...new Set(parts.map((s) => s.trim()).filter(Boolean))].join(' · ');
  if (text !== lastCredits) { lastCredits = text; $('credits').textContent = text; }
}

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// ------------------------------------------------------------------ search box
function flash(text) {
  $('msg').textContent = text;
  $('msg').hidden = false;
  $('search').classList.remove('shake'); void $('search').offsetWidth; $('search').classList.add('shake');
  clearTimeout(flash.t); flash.t = setTimeout(() => { $('msg').hidden = true; }, 3500);
}
$('search').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('zip').value.trim();
  if (!/^\d{5}$/.test(code)) return flash('Enter a 5-digit zip code.');
  if (!zips.has(code)) return flash(`${code} isn't an Alameda County zip code.`);
  $('msg').hidden = true;
  $('zip').blur();
  showZip(code);
});
$('zip').addEventListener('input', () => { $('zip').value = $('zip').value.replace(/\D/g, '').slice(0, 5); });
$('overview').addEventListener('click', showCity);
addEventListener('keydown', (e) => { if (e.key === 'Escape' && current && !flight) showCity(); });
// Links like …/#94612 go straight to that zip (also when only the # part changes).
addEventListener('hashchange', () => { const z = location.hash.slice(1); if (!tiles || z === current?.zip) return; if (z === 'demo') showMany(); else if (zips.has(z)) showZip(z); });
$('allBtn')?.addEventListener('click', () => showMany());     // the button is off the page; the three-zip view opens at #demo
// In the three-zip view, a zip's name tag or its line on the card moves the camera to that zip. All three stay on screen.
addEventListener('zipmap:focus', (e) => { const z = zips.get(e.detail); if (z && current?.multi) { orbiting = false; fly({ ...viewFor(z), heading: 55, pitch: 48 }, 1800); } });

// ------------------------------------------------------------------ start
async function start() {
  const [{ token }, geo] = await Promise.all([
    // Local server hands out the token at /api/token; the hosted copy ships it as token.json.
    fetch('/api/token').then((r) => (r.ok ? r.json() : Promise.reject())).catch(() =>
      fetch('./token.json').then((r) => r.json()).catch(() => ({}))),
    fetch('./zips.json').then((r) => r.json()),
  ]);
  for (const f of geo.features) zips.set(f.properties.zip, zipInfo(f));
  for (const [code, z] of zips) {
    const o = document.createElement('option');
    o.value = code; o.label = z.name;
    $('zips').appendChild(o);
  }
  if (!token) { $('loadText').textContent = 'No Cesium token: add CESIUM_ION_TOKEN to zipmap/.env and restart.'; return; }

  tiles = new TilesRenderer();
  tiles.registerPlugin(new CesiumIonAuthPlugin({ apiToken: token, assetId: '2275207', autoRefreshToken: true }));
  tiles.registerPlugin(new GLTFExtensionsPlugin({ dracoLoader: new DRACOLoader().setDecoderPath('./vendor/three-addons/libs/draco/gltf/') }));
  tiles.registerPlugin(new TileCompressionPlugin());
  tiles.registerPlugin(new TilesFadePlugin());
  tiles.errorTarget = 14;
  tiles.group.rotation.x = -Math.PI / 2;   // the globe's "up" is Z; three.js uses Y
  tiles.group.updateMatrixWorld(true);
  scene.add(tiles.group);
  tiles.addEventListener('load-error', (e) => {
    if (!$('loading').classList.contains('done')) {
      const msg = String(e?.error?.message || e?.error || '');
      $('loadText').textContent = /40[13]/.test(msg) ? 'Cesium turned the token down. Check zipmap/.env.'
        : /429/.test(msg) ? 'Too many loads in the last minute. Wait a minute and reload.'
        : "Couldn't reach the 3D city. Check the internet connection and reload.";
    }
  });

  controls = { enabled: false };   // flights switch this off and on; the handlers above do the moving
  layer = createLayer({ scene, camera, renderer, getTiles: () => tiles, groundAt, onHoverChange: (on) => { hoverHold = on; },
    lookAt: (lat, lng) => { if (!flight) fly({ ...view, lat, lng, dist: Math.min(view.dist, 3500), pitch: 55 }, 1500); } });

  // Open on the whole county, fully loaded before the curtain lifts.
  aim(camera, view);
  renderer.setAnimationLoop(frame);
  await preload(view, (p) => { $('loadBar').style.width = Math.round(p * 100) + '%'; });
  stopScouting();
  $('loading').classList.add('done');

  const fromLink = location.hash.slice(1);
  // A plain link (no zip after the #) opens on the three-zip demo view, so the demo is one click away from nothing.
  if (zips.has(fromLink)) setTimeout(() => showZip(fromLink), 900);
  else setTimeout(() => showMany().then((ok) => { if (!ok) $('zip').focus(); }), 900);
}
start();

// For teammates wiring in the model: window.zipmap.show('94612'), window.zipmap.city(), window.zipmap.zips
window.zipmap = { show: showZip, showMany, city: showCity, get zips() { return [...zips.values()]; }, get results() { return layer?.results; } };
