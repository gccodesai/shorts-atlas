// Shorts Atlas Daily: watch a Short, guess on the map where it was filmed.
// Progress, streaks and guesses live only in this browser (localStorage); the API is asked
// for one round's answer only after the player has locked in a guess.
import { paperStyle } from './mapstyle.js';
import { km, points, emoji, formatKm, shareText, pts, MAX_POINTS, encodeGuesses, beatShare } from './daily-score.js';

const CONFIG = window.SHORTS_ATLAS_CONFIG || {};
const API = (CONFIG.apiUrl || '').replace(/\/api\/search$/, '');
const YT_ID = /^[\w-]{11}$/;
const $ = (id) => document.getElementById(id);
const els = {
  tag: $('daily-tag'), roundLabel: $('round-label'), score: $('score'), game: $('game'), player: $('player'),
  hint: $('hint'), lock: $('lock'), centre: $('centre'), guessBar: $('guess-bar'), result: $('result'),
  resultPoints: $('result-points'), resultKm: $('result-km'), resultPlace: $('result-place'), resultTitle: $('result-title'),
  next: $('next'), done: $('done'), error: $('daily-error'), map: $('map'),
};

let puzzle = null;
let progress = { guesses: [] };
let guess = null;
let map = null;
let mapReady = false;

// ---------- storage (best effort: private modes can refuse it) ----------
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
};
// Bumped with the puzzle version (worker/src/daily.js), since older progress won't match.
const progressKey = () => `sa-daily:v3:${puzzle.date}`;

// ---------- API ----------
async function api(path, init) {
  const res = await fetch(API + path, { ...init, signal: AbortSignal.timeout(10000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'Something went wrong. Please try again.');
  return data;
}

// ---------- map ----------
function initMap() {
  if (!window.maplibregl) { els.error.textContent = 'The map could not load, so the game cannot be played in this browser.'; return; }
  window.maplibregl.setWorkerUrl('/vendor/maplibre-gl-csp-worker.js');
  try {
    map = new window.maplibregl.Map({
      container: els.map, style: CONFIG.mapStyle, center: [15, 25], zoom: 0.9,
      attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false,
    });
  } catch {
    els.error.textContent = 'Your browser cannot show the map (WebGL is off), so the game cannot be played here.';
    return;
  }
  map.addControl(new window.maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.touchZoomRotate.disableRotation();
  map.on('load', () => {
    paperStyle(map);
    const empty = { type: 'FeatureCollection', features: [] };
    for (const id of ['line', 'answers', 'guesses']) map.addSource(id, { type: 'geojson', data: empty });
    map.addLayer({ id: 'line', type: 'line', source: 'line', paint: { 'line-color': '#141414', 'line-width': 1.5, 'line-dasharray': [2, 2] } });
    map.addLayer({ id: 'answers', type: 'circle', source: 'answers', paint: { 'circle-radius': 7, 'circle-color': '#F05A3B', 'circle-stroke-color': 'rgba(240,90,59,0.25)', 'circle-stroke-width': 6 } });
    map.addLayer({ id: 'guesses', type: 'circle', source: 'guesses', paint: { 'circle-radius': 7, 'circle-color': '#FAFAF7', 'circle-stroke-color': '#141414', 'circle-stroke-width': 2.5 } });
    map.on('click', (e) => placeGuess({ lat: e.lngLat.lat, lon: wrap(e.lngLat.lng) }));
    mapReady = true;
    if (puzzle) renderState();
  });
}

const wrap = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;
const point = (p) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, properties: {} });
const fc = (features) => ({ type: 'FeatureCollection', features });

function drawMap({ guesses = [], answers = [], lines = [] }) {
  if (!mapReady) return;
  map.getSource('guesses').setData(fc(guesses.map(point)));
  map.getSource('answers').setData(fc(answers.map(point)));
  map.getSource('line').setData(fc(lines.map(([a, b]) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[a.lon, a.lat], [b.lon, b.lat]] }, properties: {} }))));
}

function fit(points) {
  if (!mapReady || !points.length) return;
  const lons = points.map((p) => p.lon), lats = points.map((p) => p.lat);
  map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 70, maxZoom: 6, duration: 900 });
}

// ---------- game ----------
function current() { return progress.guesses.length; }
function total() { return progress.guesses.reduce((n, g) => n + g.points, 0); }

function placeGuess(p) {
  if (!puzzle || current() >= puzzle.rounds.length || !els.result.hidden) return;
  guess = p;
  drawMap({ guesses: [p] });
  els.lock.disabled = false;
  els.hint.textContent = 'Happy with it? Lock it in, or tap somewhere else.';
}

els.centre.addEventListener('click', () => {
  if (!mapReady) return;
  const c = map.getCenter();
  placeGuess({ lat: c.lat, lon: wrap(c.lng) });
});

els.lock.addEventListener('click', async () => {
  if (!guess) return;
  els.lock.disabled = true;
  els.error.textContent = '';
  try {
    const a = await api('/api/daily/answer', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: puzzle.date, round: current() }),
    });
    const d = km(guess, a);
    progress.guesses.push({ lat: guess.lat, lon: guess.lon, km: d, points: points(d),
      answer: { lat: a.lat, lon: a.lon, label: a.label, title: a.title } });
    store.set(progressKey(), progress);
    guess = null;
    showResult();
  } catch (e) {
    els.error.textContent = e.message;
    els.lock.disabled = false;
  }
});

els.next.addEventListener('click', () => {
  if (current() >= puzzle.rounds.length) finish();
  else { renderRound(); els.player.querySelector('iframe')?.focus(); }
});

function showResult() {
  const g = progress.guesses.at(-1);
  els.score.textContent = total().toLocaleString('en-US');
  els.resultPoints.textContent = `${emoji(g.km)} ${pts(g.points)}`;
  els.resultKm.textContent = `· ${formatKm(g.km)}`;
  els.resultPlace.textContent = g.answer.label;
  els.resultTitle.textContent = g.answer.title ? `“${g.answer.title}”` : '';
  els.next.textContent = current() >= puzzle.rounds.length ? 'See my score' : 'Next round';
  els.guessBar.hidden = true;
  els.result.hidden = false;
  drawMap({ guesses: [g], answers: [g.answer], lines: [[g, g.answer]] });
  fit([g, g.answer]);
  els.next.focus();
}

function renderRound() {
  const i = current();
  const id = puzzle.rounds[i].id;
  els.roundLabel.textContent = `Round ${i + 1} of ${puzzle.rounds.length}`;
  els.score.textContent = total().toLocaleString('en-US');
  els.result.hidden = true;
  els.guessBar.hidden = false;
  els.lock.disabled = true;
  els.hint.textContent = 'Tap the map to place your guess. Zoom in to be precise.';
  guess = null;
  drawMap({});
  if (mapReady) map.flyTo({ center: [15, 25], zoom: 0.9, duration: 600 });
  if (YT_ID.test(id)) {
    const iframe = document.createElement('iframe');
    iframe.src = `https://www.youtube-nocookie.com/embed/${id}?playsinline=1&rel=0&modestbranding=1`;
    iframe.title = `Round ${i + 1}: the Short to place on the map`;
    iframe.allow = 'autoplay; encrypted-media; picture-in-picture';
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
    els.player.replaceChildren(iframe);
  }
}

function finish() {
  els.game.hidden = true;
  els.done.hidden = false;
  els.roundLabel.textContent = 'Finished';
  els.score.textContent = total().toLocaleString('en-US');
  $('done-number').textContent = puzzle.number;
  $('done-total').textContent = total().toLocaleString('en-US');
  $('done-max').textContent = (puzzle.rounds.length * MAX_POINTS).toLocaleString('en-US');
  const grid = progress.guesses.map((g) => emoji(g.km)).join(' ');
  $('done-grid').textContent = grid;
  $('done-grid').setAttribute('aria-label', progress.guesses.map((g, i) => `Round ${i + 1}: ${pts(g.points)}`).join(', '));
  $('done-rounds').replaceChildren(...progress.guesses.map((g, i) => {
    const li = document.createElement('li');
    li.textContent = `${emoji(g.km)} ${g.answer.label}: ${pts(g.points)}, ${formatKm(g.km)}`;
    return li;
  }));
  $('done-streak').textContent = streakLine(updateStats());
  compare();
}

// ---------- how did everyone else do? ----------
const KM_LABEL = (k) => (k === null || k === undefined ? '' : !Number.isFinite(k) ? 'over 12,000 km' : `within ${k.toLocaleString('en-US')} km`);

async function compare() {
  if (progress.stats) renderCompare(progress.stats);
  try {
    let stats;
    if (!progress.submitted) {
      const r = await api('/api/daily/score', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: puzzle.date, g: encodeGuesses(progress.guesses) }),
      });
      stats = r.stats;
      progress.submitted = true;
    } else {
      stats = (await api(`/api/daily/stats?date=${puzzle.date}&rounds=${puzzle.rounds.length}`)).stats;
    }
    if (stats) { progress.stats = stats; store.set(progressKey(), progress); renderCompare(stats); }
  } catch { /* the comparison is a bonus: the score screen works without it */ }
}

function renderCompare(stats) {
  const box = $('compare');
  if (!stats?.players) return;
  const max = puzzle.rounds.length * MAX_POINTS;
  const mine = total();
  const beat = beatShare(stats.scores, mine, max);
  const n = stats.players.toLocaleString('en-US');
  $('compare-line').textContent = beat === null
    ? `You're one of the first ${n} ${stats.players === 1 ? 'player' : 'players'} today. Check back later to see how you compare.`
    : beat < 1 ? `A tough one: most of today's ${n} players scored higher. New puzzle tomorrow.`
    : beat > 99 ? `You scored higher than everyone else today, out of ${n} players.`
    : `You scored higher than ${beat}% of ${n} players today.`;
  const top = Math.max(1, ...stats.scores);
  const you = Math.min(stats.scores.length - 1, Math.floor((mine / max) * (stats.scores.length - 1) + 1e-9));
  $('compare-chart').replaceChildren(...stats.scores.map((c, i) => {
    const bar = document.createElement('span');
    bar.className = i === you ? 'bar you' : 'bar';
    bar.style.height = `${Math.max(c ? 6 : 2, Math.round((c / top) * 100))}%`;
    return bar;
  }));
  $('compare-chart').setAttribute('aria-label', `Score distribution of ${n} players; your score is highlighted`);
  $('compare-axis-max').textContent = max.toLocaleString('en-US');
  // each round: what most players managed, next to yours
  [...$('done-rounds').children].forEach((li, i) => {
    const m = stats.medianKm?.[i];
    if (m === undefined || m === null) return;
    li.querySelector('.median')?.remove();
    const span = document.createElement('span');
    span.className = 'median';
    span.textContent = ` · half of players got ${KM_LABEL(m)}`;
    li.append(span);
  });
  box.hidden = false;
}

function updateStats() {
  const stats = store.get('sa-daily-stats') || { lastDate: null, streak: 0, best: 0, played: 0 };
  if (stats.lastDate !== puzzle.date) {
    const yesterday = new Date(Date.parse(puzzle.date) - 86400000).toISOString().slice(0, 10);
    stats.streak = stats.lastDate === yesterday ? stats.streak + 1 : 1;
    stats.best = Math.max(stats.best, stats.streak);
    stats.played += 1;
    stats.lastDate = puzzle.date;
    store.set('sa-daily-stats', stats);
  }
  return stats;
}

const streakLine = (s) => `🔥 ${s.streak}-day streak · best ${s.best} · ${s.played} played`;

$('share-result').addEventListener('click', async () => {
  // The link previews as this result's card: score and colour row (guesses drawn after the day).
  const text = shareText(puzzle.number, progress.guesses, `${location.origin}/d/${puzzle.date}/${encodeGuesses(progress.guesses)}`);
  const label = $('share-result');
  if (navigator.share) {
    try { await navigator.share({ text }); return; } catch (e) { if (e?.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(text); label.textContent = 'Copied: paste it anywhere'; }
  catch { label.textContent = 'Could not copy'; }
  setTimeout(() => { label.textContent = 'Share my score'; }, 2500);
});

function renderState() {
  if (current() >= puzzle.rounds.length) {
    finish();
    drawMap({ guesses: progress.guesses, answers: progress.guesses.map((g) => g.answer), lines: progress.guesses.map((g) => [g, g.answer]) });
    fit(progress.guesses.flatMap((g) => [g, g.answer]));
    return;
  }
  els.game.hidden = false;
  renderRound();
}

async function start() {
  if (!API) { els.roundLabel.textContent = 'Not available'; els.error.textContent = 'The daily game needs the live API (it is not part of demo mode).'; return; }
  initMap();
  try {
    puzzle = await api('/api/daily');
  } catch (e) {
    els.roundLabel.textContent = 'Not ready yet';
    els.error.textContent = e.message;
    return;
  }
  if (!puzzle?.rounds?.length) return;
  els.tag.textContent = `Daily #${puzzle.number}`;
  const saved = store.get(progressKey());
  if (saved && Array.isArray(saved.guesses)) progress = saved;
  if (mapReady || !window.maplibregl) renderState();
  else els.game.hidden = false; // map 'load' will call renderState
}

start();
