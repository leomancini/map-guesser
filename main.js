import * as maplibregl from './vendor/maplibre/maplibre-gl.mjs';
import { CITIES } from './cities.js';

// Keep imagery and libraries on the device between visits (see sw.js).
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

const ROUNDS = 5;
const MAX_POINTS = 100;
const EARTH_RADIUS_KM = 6371;
const BEST_KEY = 'map-guessr-best-100';
// The globe uses one fixed level of imagery tiles (64 x 64 = 4,096 tiles for the whole planet).
// Zooming never requests a different level.
const TILE_LEVEL = 6;
// Zooming stops where those tiles are shown at their native size, so the closest view is fully sharp.
const MAX_ZOOM = TILE_LEVEL - 1;

// ---------- Geo helpers ----------

const DEG = Math.PI / 180;

function toVec({ lat, lng }) {
  const c = Math.cos(lat * DEG);
  return [c * Math.cos(lng * DEG), c * Math.sin(lng * DEG), Math.sin(lat * DEG)];
}

function toLatLng([x, y, z]) {
  const len = Math.hypot(x, y, z);
  return { lat: Math.asin(z / len) / DEG, lng: Math.atan2(y, x) / DEG };
}

function angleBetween(a, b) {
  const dLat = (b.lat - a.lat) * DEG;
  const dLng = (b.lng - a.lng) * DEG;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * DEG) * Math.cos(b.lat * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const distanceKm = (a, b) => angleBetween(a, b) * EARTH_RADIUS_KM;

/** Points along the great circle from a to b, with longitudes kept continuous. */
function greatCircle(a, b, steps = 96) {
  const va = toVec(a);
  const vb = toVec(b);
  const omega = angleBetween(a, b);
  if (omega < 1e-6) return [[a.lng, a.lat]];
  const coords = [];
  let prevLng = a.lng;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const ka = Math.sin((1 - t) * omega) / Math.sin(omega);
    const kb = Math.sin(t * omega) / Math.sin(omega);
    const p = toLatLng(va.map((v, j) => v * ka + vb[j] * kb));
    let lng = p.lng;
    while (lng - prevLng > 180) lng -= 360;
    while (lng - prevLng < -180) lng += 360;
    prevLng = lng;
    coords.push([lng, p.lat]);
  }
  return coords;
}

/** Full marks inside 25 km, then exponential falloff (about half at 1,400 km). */
function scoreFor(km) {
  if (km <= 25) return MAX_POINTS;
  return Math.round(MAX_POINTS * Math.exp(-(km - 25) / 2000));
}

const fmt = (n) => Math.round(n).toLocaleString('en-US');

// ---------- Map ----------

const EMPTY = { type: 'FeatureCollection', features: [] };
const TILE_URL = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/{z}/{y}/{x}.jpg';
const BASE_LEVEL = 4; // 256 tiles cover the planet; sharp enough for the whole-globe view
const SHARP_FROM_ZOOM = 2.5; // the sharp level only loads once you zoom in past this

// Satellite imagery: Sentinel-2 cloudless 2024 by EOX (CC BY-NC-SA 4.0: non-commercial use,
// attribution required). The 2016 edition is CC BY 4.0 but has visible seams between satellite passes.
// Pure imagery, so there are no borders, labels or roads drawn on it.
const style = {
  version: 8,
  projection: { type: 'globe' },
  sources: {
    // The guess-to-answer line lives in the style itself so it is ready before any tiles arrive.
    arc: { type: 'geojson', data: EMPTY },
    // A coarse copy of the whole planet (256 tiles) that sits underneath the sharp layer.
    // It loads almost instantly and stays in memory, so spinning the globe never shows gaps
    // while the sharp tiles for a new area arrive.
    base: {
      type: 'raster',
      tiles: [TILE_URL],
      minzoom: BASE_LEVEL,
      maxzoom: BASE_LEVEL,
      tileSize: 16,
    },
    imagery: {
      type: 'raster',
      tiles: [TILE_URL],
      // Only TILE_LEVEL exists as far as the map knows. Declaring the tiles as tiny makes the
      // map want that level even at the widest view, so nothing coarser or finer is ever asked for.
      minzoom: TILE_LEVEL,
      maxzoom: TILE_LEVEL,
      tileSize: 16, // the smallest the map accepts; with minZoom 1 below it always resolves to TILE_LEVEL
      attribution:
        '<a href="https://s2maps.eu" target="_blank">Sentinel-2 cloudless</a> by <a href="https://eox.at" target="_blank">EOX IT Services GmbH</a> (contains modified Copernicus Sentinel data 2024)',
    },
  },
  sky: {
    'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 1, 7, 0],
  },
  layers: [
    { id: 'space', type: 'background', paint: { 'background-color': '#000000' } },
    { id: 'base', type: 'raster', source: 'base', paint: { 'raster-fade-duration': 0 } },
    { id: 'imagery', type: 'raster', source: 'imagery', minzoom: SHARP_FROM_ZOOM, paint: { 'raster-fade-duration': 150 } },
    {
      id: 'arc-casing',
      type: 'line',
      source: 'arc',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#000000', 'line-width': 5, 'line-opacity': 0.6 },
    },
    {
      id: 'arc',
      type: 'line',
      source: 'arc',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': 2.5 },
    },
  ],
};

// Loading progress: tiles asked for vs tiles arrived, shown as a percentage until the globe is revealed.
const progress = { requested: 0, done: 0, shown: 0, finished: false };
function showProgress() {
  if (progress.finished || !progress.requested) return;
  const pct = Math.min(99, Math.round((100 * progress.done) / progress.requested));
  progress.shown = Math.max(progress.shown, pct); // never count backwards as more tiles are queued
  document.getElementById('progress').textContent = `${progress.shown}%`;
}

const map = new maplibregl.Map({
  container: 'globe',
  style,
  center: [10, 20],
  zoom: 1.5,
  minZoom: 1,
  maxZoom: MAX_ZOOM,
  maxPitch: 0,
  transformRequest: (url, type) => {
    if (type === 'Tile' && !progress.finished) progress.requested += 1;
    return undefined;
  },
  maxTileCacheSize: 1536, // sharp tiles kept in memory once seen; sw.js keeps them on disk beyond that
  dragRotate: false,
  pitchWithRotate: false,
  touchPitch: false,
  attributionControl: false, // credited in the page footer instead
});
// Reveal the stars and globe together once the first tiles are drawn
// (or after a few seconds regardless, so a slow tile server never leaves a blank page).
const reveal = () => {
  progress.finished = true;
  document.getElementById('progress').textContent = '100%';
  document.body.classList.add('ready');
};
const tileDone = (e) => {
  if (!e.tile) return;
  progress.done += 1;
  showProgress();
};
map.on('data', tileDone);
map.on('error', tileDone);
map.once('idle', reveal);
setTimeout(reveal, 6000);

map.touchZoomRotate.disableRotation();
map.keyboard.disableRotation();

// Keep the globe clear of the city name above and the action panel below.
const PADDING = { top: 120, bottom: 120, left: 0, right: 0 };
map.setPadding(PADDING);

/** Zoom at which the globe's diameter is `fraction` of the free space on screen. */
function zoomForDiameter(fraction, lat) {
  const { clientWidth: w, clientHeight: h } = map.getContainer();
  const free = Math.max(200, Math.min(w, h - PADDING.top - PADDING.bottom));
  return Math.log2((free * fraction * 1.25 * Math.PI * Math.cos(lat * DEG)) / 512);
}

const homeZoom = (lat = map.getCenter().lat) => zoomForDiameter(1, lat);

map.jumpTo({ zoom: homeZoom(20) });

function makePin(kind) {
  const node = document.createElement('div');
  node.className = `pin pin-${kind}`;
  node.append(document.createElement('i'));
  // Subpixel placement keeps the pin exactly under the cursor ring instead of snapping to whole pixels.
  return new maplibregl.Marker({ element: node, subpixelPositioning: true });
}

// Pins grow with zoom: about 1x at the whole-globe view, up to about 1.9x fully zoomed in.
let pinScale = 1;
function syncPinScale() {
  pinScale = Math.min(2.2, Math.max(0.7, 0.5 + map.getZoom() * 0.35));
  map.getContainer().style.setProperty('--pin-scale', pinScale.toFixed(3));
}
map.on('zoom', syncPinScale);
syncPinScale();

/** Place a pin and replay its drop animation (unless `quiet`, for a small nudge of a pin already there). */
function dropPin(pin, { lat, lng }, quiet = false) {
  pin.setLngLat([lng, lat]).addTo(map);
  if (quiet) return;
  const node = pin.getElement();
  node.classList.remove('drop');
  void node.offsetWidth;
  node.classList.add('drop');
}

const guessPin = makePin('guess');
const answerPin = makePin('answer');

function setArc(coords) {
  const src = map.getSource('arc');
  if (!src) return;
  src.setData(
    coords
      ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } }
      : EMPTY
  );
}

// The stars are drawn above the globe, so cut a hole where the globe is.
// Its on-screen radius is found by probing outward from the centre until a
// screen point no longer lands on the globe.
function syncStarMask() {
  const stars = document.getElementById('stars');
  const c = map.project(map.getCenter());
  const onGlobe = (r) => {
    const back = map.project(map.unproject([c.x + r, c.y]));
    return Math.hypot(back.x - (c.x + r), back.y - c.y) < 2;
  };
  let lo = 0;
  let hi = Math.hypot(window.innerWidth, window.innerHeight);
  if (onGlobe(hi)) lo = hi;
  else
    for (let i = 0; i < 16; i++) {
      const mid = (lo + hi) / 2;
      if (onGlobe(mid)) lo = mid;
      else hi = mid;
    }
  stars.style.setProperty('--globe-x', `${c.x}px`);
  stars.style.setProperty('--globe-y', `${c.y}px`);
  stars.style.setProperty('--globe-r', `${lo}px`);
}
map.on('move', syncStarMask);
map.on('resize', syncStarMask);
map.on('load', syncStarMask);
syncStarMask();

// Starfield around the globe. Each star has its own brightness, pace and phase;
// about a third twinkle noticeably, the rest only shimmer.
{
  const canvas = document.getElementById('stars');
  const ctx = canvas.getContext('2d');
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  const stars = Array.from({ length: 500 }, () => ({
    x: Math.random(),
    y: Math.random(),
    r: 0.4 + Math.random() * 0.8,
    base: 0.15 + Math.random() * 0.6,
    depth: Math.random() < 0.35 ? 0.5 + Math.random() * 0.5 : Math.random() * 0.15,
    speed: 0.4 + Math.random() * 1.8, // radians per second
    phase: Math.random() * Math.PI * 2,
  }));
  let dpr = 1;

  function resize() {
    dpr = Math.min(window.devicePixelRatio, 2);
    canvas.width = window.innerWidth * dpr;
    canvas.height = window.innerHeight * dpr;
    draw(performance.now());
  }

  function draw(now) {
    const t = still.matches ? 0 : now / 1000;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#fff';
    for (const s of stars) {
      const wave = 0.5 + 0.5 * Math.sin(s.phase + t * s.speed);
      ctx.globalAlpha = s.base * (1 - s.depth * wave);
      ctx.beginPath();
      ctx.arc(s.x * canvas.width, s.y * canvas.height, s.r * dpr, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  let last = 0;
  function tick(now) {
    requestAnimationFrame(tick);
    if (still.matches || now - last < 33) return; // ~30 fps is plenty
    last = now;
    draw(now);
  }

  resize();
  window.addEventListener('resize', resize);
  requestAnimationFrame(tick);
}

// ---------- Game ----------

const el = (id) => document.getElementById(id);
const ui = {
  round: el('round'),
  roundTotal: el('round-total'),
  score: el('score'),
  prompt: el('prompt'),
  cityName: el('city-name'),
  confirm: el('confirm'),
  result: el('result'),
  resultDistance: el('result-distance'),
  resultPoints: el('result-points'),
  next: el('next'),
  final: el('final'),
  finalScore: el('final-score'),
  finalMax: el('final-max'),
  finalBest: el('final-best'),
  rounds: el('rounds'),
  again: el('again'),
};

const game = {
  phase: 'guessing', // 'guessing' | 'result' | 'final'
  cities: [],
  index: 0,
  score: 0,
  guess: null,
  history: [],
};

function pickCities(n) {
  const pool = [...CITIES];
  const picked = [];
  while (picked.length < n && pool.length) {
    picked.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  }
  return picked;
}

function newGame() {
  game.cities = pickCities(ROUNDS);
  game.index = 0;
  game.score = 0;
  game.history = [];
  ui.final.hidden = true;
  ui.roundTotal.textContent = ROUNDS;
  ui.finalMax.textContent = fmt(ROUNDS * MAX_POINTS);
  startRound();
}

function startRound() {
  const city = game.cities[game.index];
  game.phase = 'guessing';
  game.guess = null;

  guessPin.remove();
  answerPin.remove();
  setArc(null);

  ui.round.textContent = game.index + 1;
  ui.score.textContent = fmt(game.score);
  ui.cityName.textContent = `${city.name}, ${city.country}`;
  ui.prompt.classList.remove('swap');
  void ui.prompt.offsetWidth;
  ui.prompt.classList.add('swap');

  // Everything keeps its place; states only swap visibility.
  syncCursor();
  ui.result.classList.add('off');
  ui.confirm.disabled = true;
  ui.confirm.hidden = false;
  ui.next.hidden = true;

  // Pull back to a neutral view without revealing anything about the answer.
  if (game.index > 0) map.easeTo({ zoom: homeZoom(), duration: 900 });
}

function setGuess(latLng) {
  // Clicking on or right next to the existing pin just nudges it; no second drop.
  let nudge = false;
  if (game.guess) {
    const a = map.project([game.guess.lng, game.guess.lat]);
    const b = map.project([latLng.lng, latLng.lat]);
    nudge = Math.hypot(a.x - b.x, a.y - b.y) < 8 * pinScale + 10;
  }
  game.guess = latLng;
  dropPin(guessPin, latLng, nudge);
  ui.confirm.disabled = false;
  syncCursor();
}

const pointsLabel = (n) => `${fmt(n)} ${n === 1 ? 'point' : 'points'}`;

function confirmGuess() {
  if (game.phase !== 'guessing' || !game.guess) return;
  const city = game.cities[game.index];
  const km = distanceKm(game.guess, city);
  const points = scoreFor(km);
  game.score += points;
  game.history.push({ city, km, points });
  game.phase = 'result';

  dropPin(answerPin, city);
  const coords = greatCircle(game.guess, city);
  setArc(coords.length > 1 ? coords : null);

  // Frame both pins: centre on the midpoint, zoom so the arc fills about 45% of the view.
  const angle = angleBetween(game.guess, city);
  const [mLng, mLat] = coords[Math.floor(coords.length / 2)];
  const span = Math.max(Math.sin(Math.min(angle, Math.PI * 0.9) / 2), 1e-4);
  const zoom = Math.min(MAX_ZOOM - 0.5, Math.max(homeZoom(mLat), zoomForDiameter(0.6 / span, mLat)));
  map.flyTo({ center: [mLng, mLat], zoom, duration: 1400, essential: false });

  const last = game.index === ROUNDS - 1;
  ui.resultDistance.textContent = `${fmt(km)} km`;
  ui.resultPoints.textContent = pointsLabel(points);
  ui.score.textContent = fmt(game.score);
  ui.next.textContent = last ? 'Finish' : 'Next';
  syncCursor();
  ui.result.classList.remove('off');
  ui.confirm.hidden = true;
  ui.next.hidden = false;
  ui.next.focus({ preventScroll: true });
}

function next() {
  if (game.phase !== 'result') return;
  if (game.index === ROUNDS - 1) return showFinal();
  game.index += 1;
  startRound();
}

function showFinal() {
  game.phase = 'final';
  let best = 0;
  try {
    best = Number(localStorage.getItem(BEST_KEY)) || 0;
  } catch {}
  const isBest = game.score > best;
  if (isBest) {
    try {
      localStorage.setItem(BEST_KEY, String(game.score));
    } catch {}
  }

  ui.finalScore.textContent = fmt(game.score);
  ui.finalBest.textContent = isBest ? 'New best' : `Best ${fmt(best)}`;
  ui.rounds.replaceChildren(
    ...game.history.map(({ city, km, points }) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'r-city';
      name.textContent = city.name;
      const dist = document.createElement('span');
      dist.className = 'r-dist';
      dist.textContent = `${fmt(km)} km`;
      const pts = document.createElement('span');
      pts.className = 'r-pts';
      pts.textContent = pointsLabel(points);
      li.append(name, dist, pts);
      return li;
    })
  );
  ui.result.classList.add('off');
  ui.next.hidden = true;
  ui.confirm.hidden = false;
  ui.confirm.disabled = true;
  ui.final.hidden = false;
  ui.again.focus({ preventScroll: true });
  map.easeTo({ zoom: homeZoom(), duration: 1200 });
}

// ---------- Input ----------

map.on('click', (e) => {
  if (game.phase !== 'guessing') return;
  // Clicks in space resolve to the globe's edge; ignore those.
  const back = map.project(e.lngLat);
  if (Math.hypot(back.x - e.point.x, back.y - e.point.y) > 4) return;
  const { lat, lng } = e.lngLat.wrap();
  setGuess({ lat, lng });
});

// The instruction sits over the globe once per page load and clears on first touch.
{
  const dismiss = () => el('hint').classList.add('off');
  map.getCanvas().addEventListener('pointerdown', dismiss, { once: true });
  map.getCanvas().addEventListener('wheel', dismiss, { once: true, passive: true });
}

// Custom cursor over the globe (mouse only; touch never shows it).
const cursor = el('cursor');
let dragging = false;

const pointer = { x: -1000, y: -1000 };

function syncCursor(target) {
  cursor.classList.toggle('aim', game.phase === 'guessing');
  cursor.classList.toggle('down', dragging);
  if (target !== undefined) cursor.classList.toggle('on', dragging || target === map.getCanvas());

  // Two rings stacked on each other never line up perfectly, so while the pointer
  // rests on your pin the cursor steps aside and the pin stands in for it.
  let onPin = false;
  if (game.guess && game.phase === 'guessing') {
    const p = map.project([game.guess.lng, game.guess.lat]);
    onPin = Math.hypot(p.x - pointer.x, p.y - pointer.y) < 8 * pinScale + 10;
  }
  cursor.classList.toggle('on-pin', onPin);
}

window.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse') return;
  pointer.x = e.clientX;
  pointer.y = e.clientY;
  cursor.style.transform = `translate3d(${e.clientX}px, ${e.clientY}px, 0)`;
  syncCursor(e.target);
});
window.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'mouse') return;
  dragging = e.target === map.getCanvas();
  syncCursor(e.target);
});
window.addEventListener('pointerup', (e) => {
  dragging = false;
  syncCursor(e.target);
});
document.documentElement.addEventListener('pointerleave', () => cursor.classList.remove('on'));
map.on('move', () => syncCursor()); // zooming can slide the pin out from under the pointer

ui.confirm.addEventListener('click', confirmGuess);
ui.next.addEventListener('click', next);
ui.again.addEventListener('click', newGame);

window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' && e.code !== 'Enter') return;
  if (e.target instanceof HTMLButtonElement) return; // the button handles its own activation
  e.preventDefault();
  if (game.phase === 'guessing') confirmGuess();
  else if (game.phase === 'result') next();
  else newGame();
});

newGame();
