// Cloudflare Worker
//   POST /api/search    {q, pageToken?, turnstileToken?}
//   GET  /api/trending  ready-made theme maps (free to load: always cached)
//   GET  /api/card?q=   1200x630 PNG share card of a search's map (cached results only)
//   GET  /api/daily     today's "where was this filmed?" puzzle (videos only, no answers)
//   POST /api/daily/answer {date, round}  one round's answer, after the player guesses
//   POST /api/daily/score {date, g}  re-score a finished game, add it to today's anonymous tally
//   GET  /api/daily/stats?date=      today's tally (players, score histogram, median distances)
//   GET  /api/daily/card?date=&g=    1200x630 PNG of a daily result (spoiler-free on the day)
//   GET  /api/health    setup check
//   scheduled           every 2 h at :17: refresh one curated theme map, build today's puzzle
//                       every 2 h at :47: vision-check a few daily candidates (vision.js)
// The only component that holds the YouTube key. Order of checks for a search:
// method/origin/size -> rate limit -> Turnstile -> guardrails -> cache (L1 + KV) -> YouTube.
import { validateQuery } from './guardrails.js';
import { searchShorts, QuotaError } from './youtube.js';
import { DEFAULT_MODEL, DEFAULT_BATCH } from './aigeo.js';
import { getCached, putCached, searchKey, readTrending, writeTrending, SEARCH_TTL, TRENDING_TTL } from './store.js';
import { nextTheme } from './trending.js';
import { renderCard, renderDailyCard } from './card.js';
import { decodeGuesses, scoreGuesses, emptyTally, summary } from './results.js';
export { DailyStats } from './results.js';
import { buildDaily, publicPuzzle, answer, dailyKey, todayUTC, isDate, isFair, fairTier, puzzleNumber, DAILY_TTL, HISTORY_DAYS } from './daily.js';
import { checkFrames, readVerdicts, writeVerdicts, PER_RUN, VISION_MODEL } from './vision.js';

export const VISION_CRON = '47 */2 * * *';

const CARD_TTL = 60 * 60; // crawlers and the per-location cache keep a card for an hour

const MAX_BODY_BYTES = 2048;
const PAGE_TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const RATE = { limit: 20, windowMs: 10 * 60 * 1000 }; // per visitor, per Worker instance
const hits = new Map(); // hashed IP -> {count, reset}. In memory only, never logged.

export default {
  async fetch(request, env, ctx) {
    return handle(request, env, ctx);
  },
  async scheduled(event, env, ctx) {
    // Separate runs, so each stays within the free plan's per-run CPU and subrequest limits.
    if (event.cron === VISION_CRON) ctx.waitUntil(runVision(env));
    else ctx.waitUntil(warmTrending(env).then(() => ensureDaily(env)));
  },
};

function stores(env, deps) {
  return { cache: deps.cache ?? globalThis.caches?.default, kv: deps.kv ?? env.CACHE ?? null };
}

const trendingSummary = (list) => list.slice(0, 12).map(({ q, n, placed, updatedAt }) => ({ q, n, placed, updatedAt }));

export async function handle(request, env, ctx = { waitUntil() {} }, deps = {}) {
  const started = Date.now();
  const origin = request.headers.get('Origin') || '';
  const cors = corsHeaders(origin, env);
  const url = new URL(request.url);

  // Setup check, safe to open in a browser: says whether the key is present, never what it is.
  if (url.pathname === '/api/health' && request.method === 'GET') {
    return json({
      ok: Boolean(env.YOUTUBE_API_KEY),
      youtubeKeySet: Boolean(env.YOUTUBE_API_KEY),
      turnstileOn: Boolean(env.TURNSTILE_SECRET),
      aiGeocoder: Boolean(aiOptions(env)),
      aiModel: aiOptions(env)?.model || null,
      geocoderMode: aiOptions(env)?.mode || 'rules',
      sharedCache: Boolean(env.CACHE),
      allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    }, 200, cors);
  }
  if (url.pathname === '/api/trending' && (request.method === 'GET' || request.method === 'OPTIONS')) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!cors['Access-Control-Allow-Origin']) return json({ code: 'origin', message: 'Origin not allowed.' }, 403, cors);
    return json({ themes: trendingSummary(await readTrending(stores(env, deps), deps.now?.() ?? Date.now())) }, 200, cors);
  }
  if (url.pathname === '/api/card' && request.method === 'GET') return card(url, env, ctx, deps);
  if (url.pathname === '/api/daily/card' && request.method === 'GET') return dailyCard(url, env, ctx, deps);
  if (url.pathname.startsWith('/api/daily')) return daily(request, url, env, cors, deps);
  if (url.pathname !== '/api/search') return json({ code: 'not_found' }, 404, cors);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ code: 'method' }, 405, cors);
  if (!cors['Access-Control-Allow-Origin']) return json({ code: 'origin', message: 'Origin not allowed.' }, 403, cors);

  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > MAX_BODY_BYTES) return json({ code: 'too_large' }, 413, cors);
  let body;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return json({ code: 'too_large' }, 413, cors);
    body = JSON.parse(text);
  } catch {
    return json({ code: 'bad_json', message: 'Bad request.' }, 400, cors);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const visitor = await sha256(ip + (env.RATE_SALT || ''));
  if (!allow(visitor, deps.now?.() ?? Date.now())) {
    return json({ code: 'rate_limited', message: 'Too many searches. Try again in a few minutes.' }, 429, cors);
  }

  if (env.TURNSTILE_SECRET) {
    const ok = await verifyTurnstile(body.turnstileToken, ip, env.TURNSTILE_SECRET, deps.fetch || fetch);
    if (!ok) return json({ code: 'bot_check', message: 'Please complete the check and try again.' }, 403, cors);
  }

  const v = validateQuery(body.q);
  if (!v.ok) {
    log({ outcome: 'blocked', code: v.code, ms: Date.now() - started });
    return json({ code: v.code, message: v.message }, 400, cors);
  }

  // "Load more": YouTube's opaque page token. Only its own alphabet is accepted.
  const pageToken = body.pageToken ?? null;
  if (pageToken !== null && (typeof pageToken !== 'string' || !PAGE_TOKEN.test(pageToken))) {
    return json({ code: 'bad_page', message: 'Bad request.' }, 400, cors);
  }

  const st = stores(env, deps);
  const key = searchKey(await sha256(v.key + '\n' + (pageToken || '')));
  const hit = await getCached(key, st);
  if (hit) {
    log({ outcome: 'ok', cached: hit.from, n: hit.data.results.length, ms: Date.now() - started });
    return json({ ...hit.data, cached: true }, 200, cors);
  }

  if (!env.YOUTUBE_API_KEY) return json({ code: 'config', message: 'The search service is not configured.' }, 500, cors);
  try {
    const { results, nextPageToken, stats } = await searchShorts(v.query, {
      apiKey: env.YOUTUBE_API_KEY, fetchImpl: deps.fetch || fetch, pageToken, ai: deps.ai ?? aiOptions(env),
    });
    const data = { query: v.query, results, nextPageToken, stats: publicStats(stats), fetchedAt: new Date().toISOString() };
    ctx.waitUntil(putCached(key, data, st, SEARCH_TTL));
    log({ outcome: 'ok', cached: false, n: results.length, rules: stats.placedByRules, ai: stats.placedByAI,
      aiTried: stats.ai?.tried ?? 0, aiRejected: stats.ai?.rejected ?? null, aiMs: stats.ai?.ms ?? 0, aiError: stats.ai?.error ?? null,
      ms: Date.now() - started });
    return json({ ...data, cached: false }, 200, cors);
  } catch (e) {
    if (e instanceof QuotaError) {
      log({ outcome: 'quota', ms: Date.now() - started });
      // Fail soft: offer the ready-made maps, which load without quota.
      const themes = trendingSummary(await readTrending(st, deps.now?.() ?? Date.now()).catch(() => []));
      return json({ code: 'quota', themes,
        message: "New searches are paused until tomorrow: today's free YouTube quota is used up. The maps under “Ready now” still load instantly." }, 503, cors);
    }
    log({ outcome: 'error', error: String(e?.message || e).slice(0, 120), ms: Date.now() - started });
    return json({ code: 'upstream', message: 'YouTube did not respond. Please try again.' }, 502, cors);
  }
}

/**
 * Scheduled warm-up: refresh ONE curated theme per run, so each run stays inside the free
 * plan's limits (10 ms CPU, 50 external subrequests) and the day's quota use is predictable
 * (every 2 hours, see wrangler.toml: 12 of the 100 daily YouTube searches).
 * The result is stored under the same key a visitor's search uses, so clicking a theme is free.
 */
export async function warmTrending(env, deps = {}) {
  const st = stores(env, deps);
  if (!st.kv || !env.YOUTUBE_API_KEY) { log({ outcome: 'warm_skipped', reason: !st.kv ? 'no_kv' : 'no_key' }); return null; }
  const now = deps.now?.() ?? Date.now();
  const index = await readTrending({ kv: st.kv }, now); // straight from KV, not a stale L1 copy
  const theme = nextTheme(new Date(now), index);
  if (!theme) return null;
  const v = validateQuery(theme.q);
  if (!v.ok) { log({ outcome: 'warm_skipped', reason: v.code }); return null; }
  try {
    const { results, nextPageToken, stats } = await searchShorts(v.query, {
      apiKey: env.YOUTUBE_API_KEY, fetchImpl: deps.fetch || fetch, ai: deps.ai ?? aiOptions(env),
    });
    const data = { query: v.query, results, nextPageToken, stats: publicStats(stats), fetchedAt: new Date(now).toISOString() };
    await putCached(searchKey(await sha256(v.key + '\n')), data, st, TRENDING_TTL);
    const entry = { q: v.query, n: results.length, placed: results.filter((r) => r.place).length, updatedAt: new Date(now).toISOString() };
    await writeTrending([entry, ...index.filter((t) => t.q !== v.query)].slice(0, 60), st);
    log({ outcome: 'warmed', n: entry.n, placed: entry.placed });
    return entry;
  } catch (e) {
    log({ outcome: e instanceof QuotaError ? 'warm_quota' : 'warm_error', error: String(e?.message || e).slice(0, 120) });
    return null;
  }
}

/** Today's puzzle, built once a day from the cached theme maps (no YouTube quota). */
export async function ensureDaily(env, deps = {}, date = todayUTC(deps.now?.() ?? Date.now())) {
  const st = stores(env, deps);
  if (!st.kv) return null;
  const existing = await getCached(dailyKey(date), st);
  if (existing) return existing.data;
  const themeResults = await cachedThemes(st.kv, deps);
  const [vision, used] = await Promise.all([readVerdicts(st.kv), recentlyUsed(st.kv, date)]);
  const puzzle = buildDaily(date, themeResults, { vision, used });
  if (!puzzle) { log({ outcome: 'daily_not_enough', themes: themeResults.length }); return null; }
  await putCached(dailyKey(date), puzzle, st, DAILY_TTL);
  log({ outcome: 'daily_built', rounds: puzzle.rounds.length });
  return puzzle;
}

/** Newest cached theme maps, stopping once there are plenty of fair Shorts (CPU limit). */
async function cachedThemes(kv, deps = {}) {
  const index = await readTrending({ kv }, deps.now?.() ?? Date.now());
  const out = [];
  let fair = 0;
  for (const t of index) {
    if (fair >= 60 || out.length >= 20) break;
    const v = validateQuery(t.q);
    if (!v.ok) continue;
    const hit = await getCached(searchKey(await sha256(v.key + '\n')), { kv });
    if (!hit) continue;
    out.push({ q: v.query, results: hit.data.results });
    fair += hit.data.results.filter(isFair).length;
  }
  return out;
}

/** Shorts used in the last two weeks' puzzles (any puzzle version): id -> date. */
async function recentlyUsed(kv, date) {
  const used = new Map();
  const days = [];
  for (let d = 1; d <= HISTORY_DAYS; d++) days.push(new Date(Date.parse(date) - d * 86400000).toISOString().slice(0, 10));
  const keys = days.flatMap((d) => [dailyKey(d), dailyKey(d, 'v2')]);
  const puzzles = await Promise.all(keys.map((k) => kv.get(k, 'json').catch(() => null)));
  puzzles.forEach((p, i) => {
    const d = days[Math.floor(i / 2)];
    for (const r of p?.rounds || []) if (!used.has(r.id) || used.get(r.id) < d) used.set(r.id, d);
  });
  return used;
}

/**
 * Vision-check a few fair Shorts that haven't been checked yet (newest themes first).
 * @returns stats, for logs and tests
 */
export async function runVision(env, deps = {}) {
  const kv = deps.kv ?? env.CACHE;
  const run = deps.aiRun ?? (env.AI ? (model, input) => env.AI.run(model, input) : null);
  if (!kv || !run || env.VISION_CHECK === 'off') return null;
  const all = await readVerdicts(kv);
  const todo = [];
  for (const { results } of await cachedThemes(kv, deps)) {
    for (const r of results) {
      if (todo.length >= PER_RUN) break;
      if (!(r.id in all) && !todo.includes(r.id) && fairTier(r) >= 0) todo.push(r.id);
    }
  }
  if (!todo.length) return { tried: 0 };
  const { verdicts, stats } = await checkFrames(todo, { run, fetchImpl: deps.fetch || fetch, model: env.VISION_MODEL || VISION_MODEL });
  for (const [id, v] of verdicts) all[id] = v;
  if (verdicts.size) await writeVerdicts(kv, all);
  log({ outcome: 'vision', ...stats });
  return stats;
}

async function daily(request, url, env, cors, deps) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (!cors['Access-Control-Allow-Origin']) return json({ code: 'origin', message: 'Origin not allowed.' }, 403, cors);
  const today = todayUTC(deps.now?.() ?? Date.now());
  const st = stores(env, deps);

  if (url.pathname === '/api/daily' && request.method === 'GET') {
    const date = url.searchParams.get('date') || today;
    // Today, or the last few days (to finish a puzzle started before midnight UTC). No future puzzles.
    if (!isDate(date) || date > today || Date.parse(today) - Date.parse(date) > 3 * 86400000) {
      return json({ code: 'bad_date', message: 'No puzzle for that day.' }, 400, cors);
    }
    const hit = await getCached(dailyKey(date), st);
    const puzzle = hit?.data || (date === today ? await ensureDaily(env, deps, date) : null);
    if (!puzzle) return json({ code: 'no_puzzle', message: "Today's puzzle isn't ready yet. Check back in a couple of hours." }, 404, cors);
    return json(publicPuzzle(puzzle), 200, cors);
  }

  if (url.pathname === '/api/daily/answer' && request.method === 'POST') {
    let body;
    try {
      const text = await request.text();
      if (text.length > 256) return json({ code: 'too_large' }, 413, cors);
      body = JSON.parse(text);
    } catch {
      return json({ code: 'bad_json', message: 'Bad request.' }, 400, cors);
    }
    if (!isDate(body?.date) || !Number.isInteger(body?.round) || body.round < 0 || body.round > 9) {
      return json({ code: 'bad_request', message: 'Bad request.' }, 400, cors);
    }
    const hit = await getCached(dailyKey(body.date), st);
    const a = hit ? answer(hit.data, body.round) : null;
    if (!a) return json({ code: 'not_found', message: 'No such round.' }, 404, cors);
    return json(a, 200, cors);
  }

  if (url.pathname === '/api/daily/score' && request.method === 'POST') {
    let body;
    try {
      const text = await request.text();
      if (text.length > 256) return json({ code: 'too_large' }, 413, cors);
      body = JSON.parse(text);
    } catch {
      return json({ code: 'bad_json', message: 'Bad request.' }, 400, cors);
    }
    // Only recent puzzles count toward a tally (today, or yesterday's for late finishers).
    if (!isDate(body?.date) || body.date > today || Date.parse(today) - Date.parse(body.date) > 86400000) {
      return json({ code: 'bad_date', message: 'That puzzle is closed.' }, 400, cors);
    }
    const hit = await getCached(dailyKey(body.date), st);
    const scored = hit && scoreGuesses(hit.data, decodeGuesses(body.g));
    if (!scored) return json({ code: 'bad_request', message: 'Bad request.' }, 400, cors);
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const who = await sha256(`${ip}|${body.date}|${env.RATE_SALT || ''}`);
    if (!allow(who, deps.now?.() ?? Date.now())) return json({ code: 'rate_limited', message: 'Too many requests.' }, 429, cors);
    const stats = await tally(env, deps, body.date, scored.rounds.length, { who, scored: stripped(scored) });
    return json({ total: scored.total, max: scored.max, stats }, 200, cors);
  }

  if (url.pathname === '/api/daily/stats' && request.method === 'GET') {
    const date = url.searchParams.get('date') || today;
    if (!isDate(date) || date > today || Date.parse(today) - Date.parse(date) > 3 * 86400000) {
      return json({ code: 'bad_date', message: 'No puzzle for that day.' }, 400, cors);
    }
    const rounds = Math.min(9, Math.max(1, Number(url.searchParams.get('rounds')) || 5));
    const stats = await tally(env, deps, date, rounds, null);
    return json({ stats }, 200, { ...cors, 'Cache-Control': 'public, max-age=60' });
  }
  return json({ code: 'method' }, 405, cors);
}

// The tally keeps distances only, never where anyone guessed.
const stripped = (scored) => ({ total: scored.total, max: scored.max, rounds: scored.rounds.map((r) => ({ km: r.km })) });

/** Add to (or read) a day's anonymous tally in its Durable Object; null if not configured. */
async function tally(env, deps, date, rounds, entry) {
  const ns = deps.stats ?? env.STATS;
  if (!ns) return entry ? summary(emptyTally(rounds), null) : null;
  try {
    const stub = ns.get(ns.idFromName(`daily:${date}`));
    const res = await stub.fetch(`https://tally/${entry ? 'add' : 'read'}?rounds=${rounds}`, entry
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry) }
      : undefined);
    return res.ok ? await res.json() : null;
  } catch (e) {
    log({ outcome: 'tally_error', error: String(e?.message || e).slice(0, 120) });
    return null;
  }
}

/**
 * A daily result as a link-preview image. Re-scored from the guesses in the URL; on the
 * puzzle's own day the guesses aren't drawn (a pin near the answer would spoil it), only
 * the score and the colour row. No origin check: crawlers fetch it.
 */
async function dailyCard(url, env, ctx, deps) {
  const date = url.searchParams.get('date') || '';
  const code = url.searchParams.get('g') || '';
  const today = todayUTC(deps.now?.() ?? Date.now());
  const st = stores(env, deps);
  const spoilerFree = date >= today;
  const l1 = new Request(`https://cache.shorts-atlas/daily-card/v1/${date}/${code}/${spoilerFree ? 's' : 'p'}`);
  try {
    if (!isDate(date) || date > today) throw new Error('bad date');
    if (st.cache) {
      const hit = await st.cache.match(l1);
      if (hit) return hit;
    }
    const hit = await getCached(dailyKey(date), st);
    const scored = hit && scoreGuesses(hit.data, decodeGuesses(code));
    if (!scored) throw new Error('no such result');
    const png = await renderDailyCard({
      number: puzzleNumber(date),
      dateLabel: new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }),
      total: scored.total, max: scored.max,
      rounds: scored.rounds.map((r) => ({ band: r.band, guess: spoilerFree ? null : r.guess })),
    });
    const res = new Response(png, { headers: {
      'Content-Type': 'image/png', 'Cache-Control': `public, max-age=${CARD_TTL}`, 'X-Content-Type-Options': 'nosniff',
    } });
    if (st.cache) ctx.waitUntil(st.cache.put(l1, res.clone()).catch(() => {}));
    log({ outcome: 'daily_card', bytes: png.length });
    return res;
  } catch (e) {
    log({ outcome: 'daily_card_error', error: String(e?.message || e).slice(0, 120) });
    return Response.redirect(`${siteUrl(env)}/og-image.png`, 302);
  }
}

/**
 * Share card for link previews. Fetched by crawlers (no Origin header), so no origin check;
 * it never calls YouTube: pins come from the cached results only, or the card shows none.
 */
async function card(url, env, ctx, deps) {
  const raw = url.searchParams.get('q') || '';
  const v = validateQuery(raw);
  const query = v.ok ? v.query : null;
  const st = stores(env, deps);
  const hash = query ? await sha256(v.key + '\n') : 'none';
  const l1 = new Request(`https://cache.shorts-atlas/card/v1/${hash}`);
  if (st.cache) {
    const hit = await st.cache.match(l1);
    if (hit) return hit;
  }
  try {
    const cached = query ? await getCached(searchKey(hash), st) : null;
    const png = await renderCard(query, cached?.data?.results || null);
    const res = new Response(png, { headers: {
      'Content-Type': 'image/png', 'Cache-Control': `public, max-age=${CARD_TTL}`, 'X-Content-Type-Options': 'nosniff',
    } });
    // Only cache cards that show real pins for long; a card without results may fill in soon.
    if (st.cache && cached) ctx.waitUntil(st.cache.put(l1, res.clone()).catch(() => {}));
    log({ outcome: 'card', cached: Boolean(cached), bytes: png.length });
    return res;
  } catch (e) {
    log({ outcome: 'card_error', error: String(e?.message || e).slice(0, 120) });
    return Response.redirect(`${siteUrl(env)}/og-image.png`, 302);
  }
}

function siteUrl(env) {
  return (env.ALLOWED_ORIGINS || 'https://shorts-atlas.pages.dev').split(',')[0].trim();
}

function aiOptions(env) {
  if (!env.AI || env.AI_GEOCODER === 'off') return null;
  return {
    run: (model, input) => env.AI.run(model, input),
    model: env.AI_MODEL || DEFAULT_MODEL,
    batchSize: Number(env.AI_BATCH) || DEFAULT_BATCH,
    mode: env.GEOCODER_MODE === 'hybrid' ? 'hybrid' : 'ai-verified',
  };
}

function publicStats(stats) {
  return {
    placedByRules: stats.placedByRules,
    placedByAI: stats.placedByAI,
    droppedByAI: stats.droppedByAI,
    ai: stats.ai ? { tried: stats.ai.tried, calls: stats.ai.calls, accepted: stats.ai.accepted, ms: stats.ai.ms, model: stats.ai.model,
      injectionStripped: stats.ai.injectionStripped, failed: Boolean(stats.ai.error) } : null,
  };
}

function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const base = { 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
  if (origin && allowed.includes(origin)) {
    return { ...base, 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' };
  }
  return base;
}

function allow(visitor, now) {
  const h = hits.get(visitor);
  if (!h || now > h.reset) {
    hits.set(visitor, { count: 1, reset: now + RATE.windowMs });
    if (hits.size > 10000) for (const [k, val] of hits) if (now > val.reset) hits.delete(k);
    return true;
  }
  h.count += 1;
  return h.count <= RATE.limit;
}

async function verifyTurnstile(token, ip, secret, fetchImpl) {
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  try {
    const res = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    return (await res.json()).success === true;
  } catch {
    return false;
  }
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' } });
}

// Outcomes only: never the query text or the visitor's IP.
function log(fields) {
  console.log(JSON.stringify(fields));
}

export const _test = { hits };
