// Two-level result cache.
//   L1: the Cache API. Free and unlimited, but each Cloudflare location keeps its own copy.
//   L2: Workers KV, one copy for the whole network (free: 100k reads, 1k writes a day).
// A search is paid for (YouTube quota) at most once a day worldwide; most repeat reads
// are served by L1 so they don't spend KV reads either.
// Everything degrades gracefully: without a KV binding the app behaves exactly as before.

export const SEARCH_TTL = 60 * 60 * 24;        // user searches: 1 day
export const TRENDING_TTL = 60 * 60 * 24 * 3;  // scheduled theme maps: 3 days (YouTube API terms allow up to 30)
const L1_TTL = 60 * 60;                         // per-location copy: 1 hour, so KV stays the source of truth
const INDEX_KEY = 'trending:v1';
const INDEX_L1_TTL = 5 * 60;

export function searchKey(hash) {
  return `s:v3:${hash}`;
}

function l1Request(key) {
  return new Request(`https://cache.shorts-atlas/${encodeURIComponent(key)}`);
}

export async function getCached(key, { cache, kv }) {
  if (cache) {
    const hit = await cache.match(l1Request(key));
    if (hit) return { data: await hit.json(), from: 'l1' };
  }
  if (kv) {
    try {
      const data = await kv.get(key, 'json');
      if (data) {
        if (cache) { try { await cache.put(l1Request(key), jsonResponse(data, L1_TTL)); } catch { /* best effort */ } }
        return { data, from: 'kv' };
      }
    } catch { /* KV read limit reached or unavailable: fall through to a live search */ }
  }
  return null;
}

export async function putCached(key, data, { cache, kv }, ttl = SEARCH_TTL) {
  const jobs = [];
  const safe = (fn) => { try { return Promise.resolve(fn()).catch(() => {}); } catch { return Promise.resolve(); } };
  if (cache) jobs.push(safe(() => cache.put(l1Request(key), jsonResponse(data, Math.min(ttl, L1_TTL)))));
  if (kv) jobs.push(safe(() => kv.put(key, JSON.stringify(data), { expirationTtl: ttl })));
  await Promise.all(jobs);
}

/** The list of ready-made theme maps, newest first. Never contains visitors' searches. */
export async function readTrending({ cache, kv }, now = Date.now()) {
  if (cache) {
    const hit = await cache.match(l1Request(INDEX_KEY));
    if (hit) return fresh(await hit.json(), now);
  }
  let list = [];
  if (kv) {
    try { list = (await kv.get(INDEX_KEY, 'json')) || []; } catch { list = []; }
  }
  if (cache) { try { await cache.put(l1Request(INDEX_KEY), jsonResponse(list, INDEX_L1_TTL)); } catch { /* best effort */ } }
  return fresh(list, now);
}

export async function writeTrending(list, { cache, kv }) {
  if (kv) await kv.put(INDEX_KEY, JSON.stringify(list), { expirationTtl: TRENDING_TTL });
  if (cache) { try { await cache.delete(l1Request(INDEX_KEY)); } catch { /* best effort */ } }
}

function fresh(list, now) {
  return (Array.isArray(list) ? list : [])
    .filter((t) => t && typeof t.q === 'string' && now - Date.parse(t.updatedAt) < TRENDING_TTL * 1000)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

function jsonResponse(data, maxAge) {
  return new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${maxAge}` },
  });
}
