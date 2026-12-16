import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildDaily, fairTier, publicPuzzle, answer, puzzleNumber, km, dailyKey } from '../worker/src/daily.js';
import { handle, ensureDaily, warmTrending, _test } from '../worker/src/index.js';
import { points, emoji, shareText, formatKm, pts } from '../web/js/daily-score.js';

const R = (id, title, lat, lon, precision = 'exact', extra = {}) =>
  ({ id: id.padEnd(11, 'x'), title, place: { lat, lon, precision, label: `Near ${id}, Far`, ...extra } });

// Spread-out Shorts with titles that don't name their place
const WORLD = [
  R('tokyo', 'midnight snack run', 35.68, 139.69), R('paris', 'morning walk', 48.86, 2.35),
  R('rio', 'beach day!', -22.9, -43.2), R('nyc', 'rush hour', 40.71, -74.0), R('sydney', 'surf check', -33.87, 151.21),
  R('cairo', 'sunset', 30.04, 31.24), R('lima', 'lunch time', -12.05, -77.04), R('delhi', 'festival night', 28.61, 77.2),
];

test('fair rounds: creator-set or tags/description city, never a title that names the place', () => {
  assert.equal(fairTier(R('a', 'midnight snack run', 35.6, 139.7)), 0);
  assert.equal(fairTier(R('b', 'Best dumplings in Taipei', 25, 121)), -1, 'title names a city');
  assert.equal(fairTier(R('c', 'pov 3am in taipei', 25, 121, 'exact', { label: 'Near Taipei, Taiwan' })), -1, 'lowercase city in title');
  assert.equal(fairTier(R('d', 'night walk', 25, 121, 'ai', { level: 'city', evidence: 'Shilin' })), 1, 'AI place from the description');
  assert.equal(fairTier(R('e', 'Shilin night walk', 25, 121, 'ai', { level: 'city', evidence: 'Shilin' })), -1, 'AI evidence is in the title');
  assert.equal(fairTier(R('f', 'x', 25, 121, 'country')), -1, 'country-level is too vague');
  assert.equal(fairTier({ id: 'bad id', title: 'x', place: { lat: 1, lon: 1, precision: 'exact' } }), -1);
});

test('a puzzle: 5 rounds, spread out, same for everyone on a date, different the next day', () => {
  const a = buildDaily('2026-12-20', [{ q: 'street food', results: WORLD }]);
  assert.equal(a.rounds.length, 5);
  assert.equal(a.number, 5);
  for (let i = 0; i < a.rounds.length; i++) for (let j = i + 1; j < a.rounds.length; j++) {
    assert.ok(km(a.rounds[i], a.rounds[j]) >= 1500, 'rounds at least 1,500 km apart');
  }
  assert.deepEqual(buildDaily('2026-12-20', [{ q: 'street food', results: [...WORLD].reverse() }]), a, 'deterministic');
  const b = buildDaily('2026-12-21', [{ q: 'street food', results: WORLD }]);
  assert.notDeepEqual(b.rounds.map((r) => r.id), a.rounds.map((r) => r.id));
});

test('creator-set locations are used before tags/description ones', () => {
  const tier1 = WORLD.map((r) => ({ ...r, id: r.id.replace(/x/g, 'y'), place: { ...r.place, precision: 'ai', level: 'city' } }));
  const p = buildDaily('2026-12-20', [{ q: 't', results: [...tier1, ...WORLD.slice(0, 5)] }]);
  assert.ok(p.rounds.every((r) => r.id.includes('x')));
});

test('no puzzle until there are at least 3 fair Shorts', () => {
  assert.equal(buildDaily('2026-12-20', [{ q: 't', results: WORLD.slice(0, 2) }]), null);
  assert.equal(buildDaily('2026-12-20', [{ q: 't', results: [R('a', 'Hanoi street food', 21, 105)] }]), null);
});

test('players get videos only; answers come one round at a time', () => {
  const p = buildDaily('2026-12-20', [{ q: 't', results: WORLD }]);
  const pub = publicPuzzle(p);
  assert.equal(JSON.stringify(pub).includes('lat'), false);
  assert.deepEqual(Object.keys(pub.rounds[0]), ['id']);
  assert.deepEqual(Object.keys(answer(p, 0)).sort(), ['label', 'lat', 'lon', 'round', 'theme', 'title']);
  assert.equal(answer(p, 9), null);
  assert.equal(puzzleNumber('2026-12-16'), 1);
});

test('scoring: points, emoji bands, share text', () => {
  assert.equal(points(0), 1000);
  assert.equal(points(25), 1000);
  assert.ok(points(500) > 750 && points(500) < 820);
  assert.ok(points(2000) > 330 && points(2000) < 400);
  assert.ok(points(5000) < 100);
  assert.ok(points(20000) >= 0);
  assert.deepEqual([100, 600, 2000, 9000].map(emoji), ['🟩', '🟨', '🟧', '🟥']);
  assert.equal(pts(1), '1 point');
  assert.equal(formatKm(1234.4), '1,234 km away');
  const text = shareText(7, [{ km: 10, points: 1000 }, { km: 4000, points: 140 }], 'https://shorts-atlas.pages.dev/daily/');
  assert.equal(text, 'Shorts Atlas Daily #7 · 1,140/2,000\n🟩🟥\nhttps://shorts-atlas.pages.dev/daily/');
  assert.ok(km({ lat: 48.86, lon: 2.35 }, { lat: 51.5, lon: -0.12 }) > 330 && km({ lat: 48.86, lon: 2.35 }, { lat: 51.5, lon: -0.12 }) < 350);
});

// ---------- API, with a fake KV holding cached theme maps ----------

const ORIGIN = 'https://shorts-atlas.pages.dev';
const ENV = { ALLOWED_ORIGINS: ORIGIN, YOUTUBE_API_KEY: 'k' };
const DAY = Date.parse('2026-12-20T09:00:00Z');
function fakeKV() {
  const store = new Map();
  return { store, get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => { store.set(k, v); } };
}
const memoryCache = () => { const s = new Map(); return { match: async (r) => s.get(r.url)?.clone(), put: async (r, res) => { s.set(r.url, res); }, delete: async (r) => s.delete(r.url) }; };
const ctx = () => ({ waitUntil() {} });
const req = (path, init = {}) => new Request(`https://api.example${path}`, { ...init, headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...(init.headers || {}) } });

// a YouTube stand-in that returns WORLD as recording-located videos
function worldYouTube() {
  return async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/search')) return Response.json({ items: WORLD.map((r) => ({ id: { videoId: r.id } })) });
    if (u.pathname.endsWith('/videos')) return Response.json({ items: WORLD.map((r) => ({ id: r.id, snippet: { title: r.title, channelId: 'c' },
      contentDetails: { duration: 'PT30S' }, status: { embeddable: true }, recordingDetails: { location: { latitude: r.place.lat, longitude: r.place.lon } } })) });
    return Response.json({ items: [] });
  };
}

beforeEach(() => _test.hits.clear());

test('the scheduled job builds today\'s puzzle from the cached theme maps', async () => {
  const kv = fakeKV();
  await warmTrending(ENV, { fetch: worldYouTube(), cache: memoryCache(), kv, now: () => DAY });
  const p = await ensureDaily(ENV, { cache: memoryCache(), kv, now: () => DAY });
  assert.equal(p.date, '2026-12-20');
  assert.ok(p.rounds.length >= 3);
  assert.ok(kv.store.has(dailyKey('2026-12-20')));
});

test('GET /api/daily and POST /api/daily/answer', async () => {
  const kv = fakeKV();
  await warmTrending(ENV, { fetch: worldYouTube(), cache: memoryCache(), kv, now: () => DAY });
  const deps = { cache: memoryCache(), kv, now: () => DAY };
  const res = await handle(req('/api/daily', { method: 'GET' }), ENV, ctx(), deps); // built on demand
  const pub = await res.json();
  assert.equal(res.status, 200);
  assert.equal(JSON.stringify(pub).includes('"lat"'), false, 'no answers before guessing');
  const a = await (await handle(req('/api/daily/answer', { method: 'POST', body: JSON.stringify({ date: pub.date, round: 1 }) }), ENV, ctx(), deps)).json();
  assert.ok(Number.isFinite(a.lat) && typeof a.label === 'string');
  for (const body of [{ date: pub.date, round: 99 }, { date: 'nope', round: 0 }, { date: pub.date, round: '1' }]) {
    const r = await handle(req('/api/daily/answer', { method: 'POST', body: JSON.stringify(body) }), ENV, ctx(), deps);
    assert.ok([400, 404].includes(r.status), JSON.stringify(body));
  }
  const future = await handle(req('/api/daily?date=2026-12-25', { method: 'GET' }), ENV, ctx(), deps);
  assert.equal(future.status, 400, 'no peeking at future puzzles');
  const bad = await handle(new Request('https://api.example/api/daily', { headers: { Origin: 'https://evil.example' } }), ENV, ctx(), deps);
  assert.equal(bad.status, 403);
});

test('before any theme maps exist, the API says the puzzle is not ready', async () => {
  const res = await handle(req('/api/daily', { method: 'GET' }), ENV, ctx(), { cache: memoryCache(), kv: fakeKV(), now: () => DAY });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'no_puzzle');
});

test('a title naming any place, in any case, is not a fair round', () => {
  // The answer is elsewhere, but the title says sydney: misleading at best.
  assert.equal(fairTier(R('g', 'trying the best kebab in sydney', 53.41, -2.98)), -1);
  assert.equal(fairTier(R('h', 'my first time in japan', 35.6, 139.7)), -1);
  assert.equal(fairTier(R('i', 'kebab crawl part 2', 35.6, 139.7)), 0);
});

test('a same-name town counts only when its country is confirmed', () => {
  const liverpool = (extra) => R('liv', 'kebab crawl part 2', 53.41, -2.98, 'ai',
    { level: 'city', label: 'Liverpool, United Kingdom', cc: 'GB', evidence: 'Liverpool', ...extra });
  assert.equal(fairTier(liverpool({ confirmed: false })), -1, 'model guess only');
  assert.equal(fairTier(liverpool({})), -1, 'older cached result without the flag');
  assert.equal(fairTier(liverpool({ confirmed: true })), 1, 'text or channel backs the country');
});

test('five rounds even when the fair Shorts are close together: spacing relaxes 1,500 → 800 → 300 km', () => {
  const EUROPE = [
    R('lisbon', 'a', 38.72, -9.14), R('madrid', 'b', 40.42, -3.7), R('paris', 'c', 48.86, 2.35),
    R('berlin', 'd', 52.52, 13.4), R('rome', 'e', 41.9, 12.5), R('vienna', 'f', 48.2, 16.37),
  ];
  const p = buildDaily('2026-12-20', [{ q: 't', results: EUROPE }]);
  assert.equal(p.rounds.length, 5);
  for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) assert.ok(km(p.rounds[i], p.rounds[j]) >= 300);
});

test('text-only Shorts are out: by title, and by the vision check', () => {
  assert.equal(fairTier(R('q', 'best motivational quotes', 35.6, 139.7)), -1);
  assert.equal(fairTier(R('l', 'song lyrics status', 35.6, 139.7)), -1);
  const p = buildDaily('2026-12-20', [{ q: 't', results: WORLD }], { vision: { [WORLD[0].id]: 0, [WORLD[1].id]: 0, [WORLD[2].id]: 0 } });
  assert.ok(p.rounds.every((r) => ![WORLD[0].id, WORLD[1].id, WORLD[2].id].includes(r.id)));
});

test('Shorts whose frame shows a place come first', () => {
  const vision = Object.fromEntries(WORLD.slice(3).map((r) => [r.id, 2]));
  const p = buildDaily('2026-12-20', [{ q: 't', results: WORLD }], { vision });
  assert.deepEqual(p.rounds.map((r) => r.id).sort(), WORLD.slice(3).map((r) => r.id).sort());
});

test('no repeats: one Short per channel, and recent puzzles\' Shorts only as a last resort', () => {
  const sameChannel = WORLD.map((r, i) => ({ ...r, channel: i < 4 ? 'Same Channel' : `ch${i}` }));
  const p = buildDaily('2026-12-20', [{ q: 't', results: sameChannel }]);
  assert.ok(p.rounds.filter((r) => sameChannel.find((x) => x.id === r.id).channel === 'Same Channel').length <= 1);

  const yesterday = buildDaily('2026-12-19', [{ q: 't', results: WORLD }]);
  const used = new Map(yesterday.rounds.map((r) => [r.id, '2026-12-19']));
  const today = buildDaily('2026-12-20', [{ q: 't', results: WORLD }], { used });
  const fresh = WORLD.length - used.size; // 3 unused Shorts: all of them go in before any repeat
  const repeats = today.rounds.filter((r) => used.has(r.id)).length;
  assert.equal(today.rounds.length - repeats, fresh);
});
