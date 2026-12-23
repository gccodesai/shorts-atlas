import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeGuesses, decodeGuesses, scoreGuesses, band, emptyTally, addToTally, summary, DailyStats } from '../worker/src/results.js';
import { beatShare } from '../web/js/daily-score.js';
import { dailyFromPath, dailyShareMeta, applyMeta } from '../worker/src/share.js';
import { handle } from '../worker/src/index.js';
import { dailyKey } from '../worker/src/daily.js';

const PUZZLE = {
  date: '2026-12-20', number: 5,
  rounds: [
    { id: 'aaaaaaaaaaa', lat: 35.68, lon: 139.69, label: 'Tokyo, Japan' },
    { id: 'bbbbbbbbbbb', lat: 48.86, lon: 2.35, label: 'Paris, France' },
    { id: 'ccccccccccc', lat: -22.9, lon: -43.2, label: 'Rio de Janeiro, Brazil' },
  ],
};
const GUESSES = [{ lat: 35.7, lon: 139.7 }, { lat: 52.52, lon: 13.4 }, { lat: 40.7, lon: -74 }];

test('guesses round-trip through a short share code, ~1 km precision', () => {
  const code = encodeGuesses(GUESSES);
  assert.match(code, /^[A-Za-z0-9_-]+$/);
  assert.equal(code.length, 16);
  const back = decodeGuesses(code);
  back.forEach((g, i) => { assert.ok(Math.abs(g.lat - GUESSES[i].lat) < 0.01 && Math.abs(g.lon - GUESSES[i].lon) < 0.01); });
  assert.deepEqual(decodeGuesses(encodeGuesses([{ lat: 10, lon: 190 }]))[0], { lat: 10, lon: -170 }, 'longitude wraps');
  for (const bad of ['', 'short', '!!!!!!!!', 'x'.repeat(60), null, 'AAAAAAA']) assert.equal(decodeGuesses(bad), null, String(bad));
});

test('the server re-scores guesses against the stored answers', () => {
  const s = scoreGuesses(PUZZLE, GUESSES);
  assert.equal(s.rounds[0].points, 1000);
  assert.deepEqual(s.rounds.map((r) => r.band), [0, 1, 3]);
  assert.equal(s.max, 3000);
  assert.equal(s.total, s.rounds.reduce((n, r) => n + r.points, 0));
  assert.equal(scoreGuesses(PUZZLE, GUESSES.slice(0, 2)), null, 'wrong number of rounds');
  assert.deepEqual([band(250), band(251), band(1000), band(3001)], [0, 1, 1, 3]);
});

test('tally: score histogram, median distances, and no percentile until there are 5 others', () => {
  const t = emptyTally(3);
  const me = scoreGuesses(PUZZLE, GUESSES);
  addToTally(t, me);
  assert.equal(summary(t, me).beat, null);
  for (let i = 0; i < 6; i++) addToTally(t, scoreGuesses(PUZZLE, [{ lat: 0, lon: 0 }, { lat: 0, lon: 0 }, { lat: 0, lon: 0 }]));
  const s = summary(t, me);
  assert.equal(s.players, 7);
  assert.equal(s.beat, 100);
  assert.equal(beatShare(s.scores, me.total, me.max), 100, 'the browser computes the same');
  assert.equal(s.scores.reduce((a, b) => a + b, 0), 7);
  assert.equal(s.medianKm.length, 3);
  assert.ok(s.medianKm[0] >= 5000, 'most players were far off in round 1');
});

function fakeStorage() {
  const m = new Map();
  let alarm = null;
  return { m, get: async (k) => structuredClone(m.get(k)), put: async (k, v) => { m.set(k, structuredClone(v)); },
    getAlarm: async () => alarm, setAlarm: async (t) => { alarm = t; }, deleteAll: async () => { m.clear(); }, get alarm() { return alarm; } };
}
function fakeNamespace() {
  const objects = new Map();
  return {
    objects,
    idFromName: (n) => n,
    get: (id) => {
      if (!objects.has(id)) objects.set(id, new DailyStats({ storage: fakeStorage() }));
      const obj = objects.get(id);
      return { fetch: (url, init) => obj.fetch(new Request(url, init)) };
    },
  };
}

test('one Durable Object per day: counts each player once, deletes itself after 15 days', async () => {
  const obj = new DailyStats({ storage: fakeStorage() });
  const scored = { total: 1500, max: 3000, rounds: [{ km: 10 }, { km: 900 }, { km: 9000 }] };
  const add = (who) => obj.fetch(new Request('https://tally/add?rounds=3', { method: 'POST', body: JSON.stringify({ who, scored }) })).then((r) => r.json());
  assert.equal((await add('a')).players, 1);
  assert.equal((await add('a')).players, 1, 'same player again: not counted');
  assert.equal((await add('b')).players, 2);
  assert.ok(obj.ctx.storage.alarm > Date.now() + 14 * 86400000);
  await obj.alarm();
  assert.equal((await (await obj.fetch(new Request('https://tally/read?rounds=3'))).json()).players, 0);
});

const ORIGIN = 'https://shorts-atlas.pages.dev';
const ENV = { ALLOWED_ORIGINS: ORIGIN, YOUTUBE_API_KEY: 'k' };
const DAY = Date.parse('2026-12-20T09:00:00Z');
const kvWith = (puzzle) => {
  const store = new Map([[dailyKey(puzzle.date), JSON.stringify(puzzle)]]);
  return { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => { store.set(k, v); } };
};
const ctx = () => ({ waitUntil() {} });
const post = (path, body, ip = '1.2.3.4') => new Request(`https://api.example${path}`, {
  method: 'POST', body: JSON.stringify(body), headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
});

test('POST /api/daily/score re-scores, adds to the tally, and refuses made-up results', async () => {
  const deps = { kv: kvWith(PUZZLE), stats: fakeNamespace(), now: () => DAY };
  const g = encodeGuesses(GUESSES);
  const res = await handle(post('/api/daily/score', { date: PUZZLE.date, g }), ENV, ctx(), deps);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.total, scoreGuesses(PUZZLE, decodeGuesses(g)).total);
  assert.equal(body.stats.players, 1);
  const stored = [...deps.stats.objects.values()][0].ctx.storage.m.get('tally');
  assert.equal(JSON.stringify(stored).includes('139.'), false, 'guess locations are never stored');
  for (const bad of [{ date: PUZZLE.date, g: encodeGuesses(GUESSES.slice(0, 2)) }, { date: PUZZLE.date, g: 'nope' },
    { date: '2026-12-10', g }, { date: '2026-12-21', g }]) {
    const r = await handle(post('/api/daily/score', bad, '5.6.7.8'), ENV, ctx(), deps);
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  const read = await handle(new Request(`https://api.example/api/daily/stats?date=${PUZZLE.date}&rounds=3`, { headers: { Origin: ORIGIN } }), ENV, ctx(), deps);
  assert.equal((await read.json()).stats.players, 1);
});

test('GET /api/daily/card: a PNG, re-scored, spoiler-free on the day', async () => {
  const g = encodeGuesses(GUESSES);
  const get = (now) => handle(new Request(`https://api.example/api/daily/card?date=${PUZZLE.date}&g=${g}`), ENV, ctx(), { kv: kvWith(PUZZLE), now: () => now });
  const today = await get(DAY);
  assert.equal(today.status, 200);
  assert.equal(today.headers.get('Content-Type'), 'image/png');
  const sameDay = new Uint8Array(await today.arrayBuffer());
  const later = new Uint8Array(await (await get(DAY + 2 * 86400000)).arrayBuffer());
  assert.notDeepEqual(sameDay, later, 'guess pins appear once the day is over');
  const bad = await handle(new Request(`https://api.example/api/daily/card?date=${PUZZLE.date}&g=AAAA`), ENV, ctx(), { kv: kvWith(PUZZLE), now: () => DAY });
  assert.equal(bad.status, 302, 'falls back to the default preview image');
});

test('daily share links: /d/<date>/<code> previews the result card', () => {
  const code = encodeGuesses(GUESSES);
  assert.deepEqual(dailyFromPath(`/d/2026-12-20/${code}`), { date: '2026-12-20', code });
  for (const bad of ['/d/2026-12-20', '/d/x/abcdefgh', `/d/2026-12-20/${code}/extra`, '/d/2026-12-20/<script>']) assert.equal(dailyFromPath(bad), null, bad);
  const meta = dailyShareMeta({ date: '2026-12-20', code }, { site: ORIGIN, api: 'https://api.example' });
  assert.equal(meta['og:image'], `https://api.example/api/daily/card?date=2026-12-20&g=${code}`);
  const html = '<title>x</title><meta name="description" content="d"><meta property="og:image" content="old"><meta property="og:url" content="u">';
  assert.ok(applyMeta(html, meta).includes(meta['og:image'].replace(/&/g, '&amp;')));
});
