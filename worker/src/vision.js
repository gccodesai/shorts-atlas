// Visual check for daily rounds: does the Short actually show a place?
//
// Some Shorts are text on a plain background, slideshows, memes or screenshots. Their
// metadata can still name a real place, but they make a useless "where was this filmed?"
// round. A vision model looks at one frame from the middle of each candidate (YouTube's
// auto-generated mq2.jpg frame, not the creator's custom thumbnail, which is often text)
// and sorts it:
//   2 place    real footage showing surroundings: street, landscape, market, a room
//   1 closeup  real footage, but only food, a face or an object
//   0 graphic  mostly text, a title card, slideshow, meme, screenshot, map or animation
// The daily game never uses 0, prefers 2, and uses 1 or unchecked Shorts only to fill gaps.
//
// Budget: a separate scheduled run every 2 h checks a few new candidates (PER_RUN), so no
// single run gets near the free plan's CPU or subrequest limits. Llama 3.2 11B Vision costs
// about 4,400 Neurons per million input tokens: a few Neurons per frame.

export const VISION_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
export const VISION_KEY = 'vision:v1';
export const PER_RUN = 6;
const MAX_KEPT = 4000;
export const VISION_TTL = 60 * 60 * 24 * 30;
const TIMEOUT_MS = 15000;

export const frameUrl = (id) => `https://i.ytimg.com/vi/${id}/mq2.jpg`;

export const VISION_PROMPT = `You screen frames from short videos for a geography game, where players guess where a video was filmed.
Look at this frame from the middle of a video and classify it. Reply with JSON only, like {"kind":"place","text_heavy":false}.
kind is one of:
"place": a real camera shot that shows surroundings, such as a street, landscape, market, beach, building, or the inside of a shop or restaurant.
"closeup": a real camera shot of only food, a face, hands or an object, with little or no surroundings visible.
"graphic": mostly text, a title card, a slideshow, a meme, a screenshot, a map, an animation or a drawing.
text_heavy is true if written text covers a large part of the frame.`;

/** Model output -> 2 | 1 | 0, or null if it can't be read. */
export function parseVerdict(out) {
  let r = out?.response ?? out?.result?.response ?? out;
  if (r && typeof r === 'object' && typeof r.kind === 'string') r = JSON.stringify(r);
  if (typeof r !== 'string') return null;
  let kind = null;
  let textHeavy = false;
  const start = r.indexOf('{');
  const end = r.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const j = JSON.parse(r.slice(start, end + 1));
      kind = typeof j.kind === 'string' ? j.kind.toLowerCase().trim() : null;
      textHeavy = j.text_heavy === true || j.text_heavy === 'true';
    } catch { /* fall back to words */ }
  }
  if (!kind) kind = (r.toLowerCase().match(/\b(place|closeup|close-up|graphic)\b/) || [])[1]?.replace('-', '') || null;
  if (kind === 'graphic' || textHeavy) return 0;
  if (kind === 'place') return 2;
  if (kind === 'closeup') return 1;
  return null;
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`timeout after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(t));
}

let agreeing = null;     // Meta's licence for Llama 3.2 Vision: one shared "agree" request per account
let imageAsArray = false; // fall back to a byte array if the model rejects base64

async function classify(run, model, bytes) {
  const input = () => ({
    messages: [{ role: 'user', content: VISION_PROMPT }],
    image: imageAsArray ? [...new Uint8Array(bytes)] : toBase64(bytes),
    max_tokens: 60,
    temperature: 0,
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await withTimeout(run(model, input()), TIMEOUT_MS);
    } catch (e) {
      const msg = String(e?.message || e);
      if (/agree|licen[cs]e|terms/i.test(msg) && attempt < 2) {
        // Parallel calls can all hit this at once: they share one "agree" request.
        agreeing ||= withTimeout(run(model, { prompt: 'agree' }), TIMEOUT_MS).catch(() => {});
        await agreeing;
        continue;
      }
      if (!imageAsArray && /image|input|schema|type/i.test(msg)) { imageAsArray = true; continue; }
      throw e;
    }
  }
  throw new Error('vision: gave up');
}

/**
 * Check frames for a few video IDs.
 * @returns Map<id, 2|1|0|-1>  -1 = no frame available (don't try again); missing = try later
 */
export async function checkFrames(ids, { run, fetchImpl = fetch, model = VISION_MODEL }) {
  const verdicts = new Map();
  const stats = { tried: ids.length, place: 0, closeup: 0, graphic: 0, noFrame: 0, failed: 0, error: null };
  await Promise.all(ids.map(async (id) => {
    try {
      const res = await withTimeout(fetchImpl(frameUrl(id)), TIMEOUT_MS);
      if (!res.ok) { verdicts.set(id, -1); stats.noFrame++; return; }
      const bytes = await res.arrayBuffer();
      if (bytes.byteLength < 1000 || bytes.byteLength > 200000) { verdicts.set(id, -1); stats.noFrame++; return; }
      const v = parseVerdict(await classify(run, model, bytes));
      if (v === null) { stats.failed++; return; }
      verdicts.set(id, v);
      stats[['graphic', 'closeup', 'place'][v]]++;
    } catch (e) {
      stats.failed++;
      stats.error = String(e?.message || e).slice(0, 120);
    }
  }));
  return { verdicts, stats };
}

/**
 * {id: verdict} kept in one KV value, at most MAX_KEPT. The whole list starts over every
 * 30 days (YouTube's limit for keeping API data), so no verdict is older than that.
 * Stored as {since: ISO date, v: {id: verdict}}.
 */
export async function readVerdicts(kv, now = Date.now()) {
  if (!kv) return {};
  try {
    const stored = await kv.get(VISION_KEY, 'json');
    if (!stored?.since || now - Date.parse(stored.since) >= VISION_TTL * 1000) return {};
    return stored.v || {};
  } catch { return {}; }
}

export async function writeVerdicts(kv, all, now = Date.now()) {
  let since = new Date(now).toISOString();
  try {
    const stored = await kv.get(VISION_KEY, 'json');
    if (stored?.since && now - Date.parse(stored.since) < VISION_TTL * 1000) since = stored.since;
  } catch { /* start a new list */ }
  const keys = Object.keys(all);
  const v = keys.length > MAX_KEPT ? Object.fromEntries(keys.slice(-MAX_KEPT).map((k) => [k, all[k]])) : all;
  const ttl = Math.max(60, Math.round(VISION_TTL - (now - Date.parse(since)) / 1000));
  try { await kv.put(VISION_KEY, JSON.stringify({ since, v }), { expirationTtl: ttl }); } catch { /* best effort */ }
}
