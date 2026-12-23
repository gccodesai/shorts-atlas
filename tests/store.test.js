import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handle, warmTrending, _test } from '../worker/src/index.js';
import { nextTheme, themesFor, THEMES } from '../worker/src/trending.js';
import { validateQuery } from '../worker/src/guardrails.js';
import { TRENDING_TTL, SEARCH_TTL } from '../worker/src/store.js';

const ORIGIN = 'https://shorts-atlas.pages.dev';
const ENV = { ALLOWED_ORIGINS: ORIGIN, YOUTUBE_API_KEY: 'test-key' };
const DEC = Date.parse('2026-12-15T10:17:00Z');

function fakeKV() {
  const store = new Map();
  const ops = { get: 0, put: 0 };
  return {
    store, ops,
    async get(key, type) { ops.get++; const e = store.get(key); return e ? (type === 'json' ? JSON.parse(e.value) : e.value) : null; },
    async put(key, value, opts = {}) { ops.put++; store.set(key, { value, ttl: opts.expirationTtl }); },
  };
}
function memoryCache() {
  const store = new Map();
  return {
    store,
    match: async (req) => store.get(req.url)?.clone(),
    put: async (req, res) => { store.set(req.url, res); },
    delete: async (req) => store.delete(req.url),
  };
}
function fakeYouTube({ quota = false } = {}) {
  const calls = [];
  const fetch = async (url) => {
    const u = new URL(url);
    calls.push(u);
    if (quota) return Response.json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 });
    if (u.pathname.endsWith('/search')) return Response.json({ items: [{ id: { videoId: 'aaaaaaaaaaa' } }] });
    if (u.pathname.endsWith('/videos')) return Response.json({ items: [{ id: 'aaaaaaaaaaa', snippet: { title: 'Dumplings in Taipei', channelId: 'c1' },
      contentDetails: { duration: 'PT30S' }, status: { embeddable: true } }] });
    return Response.json({ items: [] });
  };
  return { fetch, calls };
}
const post = (q, origin = ORIGIN) => new Request('https://api.example/api/search', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '1.1.1.1' }, body: JSON.stringify({ q }) });
const get = (path, origin = ORIGIN) => new Request(`https://api.example${path}`, { headers: { Origin: origin } });
const ctx = () => { const p = []; return { waitUntil: (x) => p.push(x), done: () => Promise.all(p) }; };

beforeEach(() => _test.hits.clear());

test('a search is paid for once: other locations read it from the shared KV cache', async () => {
  const kv = fakeKV();
  const yt = fakeYouTube();
  const c = ctx();
  await handle(post('street food'), ENV, c, { fetch: yt.fetch, cache: memoryCache(), kv });
  await c.done();
  const calls = yt.calls.length;
  const [[, entry]] = [...kv.store].filter(([k]) => k.startsWith('s:'));
  assert.equal(entry.ttl, SEARCH_TTL);
  // a different Cloudflare location: empty L1, same KV
  const res = await handle(post('Street Food'), ENV, ctx(), { fetch: yt.fetch, cache: memoryCache(), kv });
  assert.equal((await res.json()).cached, true);
  assert.equal(yt.calls.length, calls, 'no YouTube calls');
  for (const k of kv.store.keys()) assert.equal(k.includes('street'), false, 'keys are hashes, never the query');
});

test('without a KV binding the app works exactly as before', async () => {
  const res = await handle(post('street food'), ENV, ctx(), { fetch: fakeYouTube().fetch, cache: memoryCache() });
  assert.equal(res.status, 200);
  assert.equal(await warmTrending(ENV, { fetch: fakeYouTube().fetch, cache: memoryCache() }), null);
});

test('the scheduled job warms one theme, under the same key a visitor search uses', async () => {
  const kv = fakeKV();
  const yt = fakeYouTube();
  const entry = await warmTrending(ENV, { fetch: yt.fetch, cache: memoryCache(), kv, now: () => DEC });
  assert.equal(entry.q, THEMES[0].q);
  assert.equal(yt.calls.filter((u) => u.pathname.endsWith('/search')).length, 1, 'one YouTube search per run');
  const ttl = [...kv.store].find(([k]) => k.startsWith('s:'))[1].ttl;
  assert.equal(ttl, TRENDING_TTL);
  // a visitor clicking that theme costs nothing
  const n = yt.calls.length;
  const res = await handle(post(THEMES[0].q), ENV, ctx(), { fetch: yt.fetch, cache: memoryCache(), kv });
  assert.equal((await res.json()).cached, true);
  assert.equal(yt.calls.length, n);
  // the next run picks a different theme
  const second = await warmTrending(ENV, { fetch: yt.fetch, cache: memoryCache(), kv, now: () => DEC + 7200e3 });
  assert.notEqual(second.q, entry.q);
});

test('GET /api/trending lists ready-made maps, newest first, for allowed origins only', async () => {
  const kv = fakeKV();
  for (let i = 0; i < 3; i++) await warmTrending(ENV, { fetch: fakeYouTube().fetch, cache: memoryCache(), kv, now: () => DEC + i * 1000 });
  const res = await handle(get('/api/trending'), ENV, ctx(), { cache: memoryCache(), kv, now: () => DEC + 5000 });
  const { themes } = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(themes.map((t) => t.q), [THEMES[2].q, THEMES[1].q, THEMES[0].q]);
  assert.deepEqual(Object.keys(themes[0]).sort(), ['n', 'placed', 'q', 'updatedAt']);
  const bad = await handle(get('/api/trending', 'https://evil.example'), ENV, ctx(), { cache: memoryCache(), kv });
  assert.equal(bad.status, 403);
});

test('old theme maps drop off the list after their 3 days', async () => {
  const kv = fakeKV();
  await warmTrending(ENV, { fetch: fakeYouTube().fetch, cache: memoryCache(), kv, now: () => DEC });
  const later = DEC + (TRENDING_TTL + 60) * 1000;
  const res = await import('../worker/src/store.js').then((m) => m.readTrending({ kv }, later));
  assert.equal(res.length, 0);
});

test('when the quota runs out, a search offers the ready-made maps instead of a dead end', async () => {
  const kv = fakeKV();
  await warmTrending(ENV, { fetch: fakeYouTube().fetch, cache: memoryCache(), kv, now: () => DEC });
  const res = await handle(post('volcano lightning'), ENV, ctx(), { fetch: fakeYouTube({ quota: true }).fetch, cache: memoryCache(), kv, now: () => DEC + 1000 });
  const body = await res.json();
  assert.equal(res.status, 503);
  assert.equal(body.code, 'quota');
  assert.equal(body.themes[0].q, THEMES[0].q);
});

test('a quota error during warm-up leaves the list untouched', async () => {
  const kv = fakeKV();
  const r = await warmTrending(ENV, { fetch: fakeYouTube({ quota: true }).fetch, cache: memoryCache(), kv, now: () => DEC });
  assert.equal(r, null);
  assert.equal(kv.ops.put, 0);
});

test('themes: all pass the guardrails, are unique, and seasonal ones only run in season', () => {
  const qs = THEMES.map((t) => t.q);
  assert.equal(new Set(qs).size, qs.length);
  for (const q of qs) assert.equal(validateQuery(q).ok, true, q);
  const dec = themesFor(new Date('2026-12-15T00:00:00Z')).map((t) => t.q);
  const jul = themesFor(new Date('2026-07-15T00:00:00Z')).map((t) => t.q);
  assert.ok(dec.includes('christmas lights') && !dec.includes('monsoon'));
  assert.ok(jul.includes('monsoon') && !jul.includes('christmas lights'));
  // the stalest theme goes next; never-warmed ones first
  const idx = [{ q: 'street food', updatedAt: '2026-12-15T08:00:00Z' }, { q: 'night market', updatedAt: '2026-12-15T06:00:00Z' }];
  assert.equal(nextTheme(new Date(DEC), idx).q, 'snow');
  const all = themesFor(new Date(DEC)).map((t, i) => ({ q: t.q, updatedAt: new Date(DEC - (i + 1) * 1000).toISOString() }));
  assert.equal(nextTheme(new Date(DEC), all).q, all.at(-1).q);
});
