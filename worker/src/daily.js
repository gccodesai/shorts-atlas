// Shorts Atlas Daily: "where was this filmed?", five Shorts a day.
//
// Rounds come from the ready-made theme maps already in the cache, so a puzzle costs no
// YouTube quota. Only fair Shorts qualify. The YouTube player shows the title, so the title
// must not name the place (neither geocoder rule nor the city's name finds it there), and:
//   tier 0: the creator set a recording location (precision "exact"): the answer is certain;
//   tier 1: a city found in the tags or description (rules or AI-verified, city level).
// Tier 0 Shorts are used first.
//   A tier-1 town whose name exists in another country (Liverpool, UK / Liverpool, Sydney)
//   is used only when something besides the model backs the country: the text or the
//   channel's country (see checkNamesake in aigeo.js).
// Also out: titles that sound like text-only Shorts (lyrics, quotes, facts, edits...), and
// Shorts whose middle frame a vision model judged to be text or graphics (vision.js). Shorts
// it judged to show a real place come first.
// No repeats: one Short per channel and per title in a puzzle, and Shorts used in the last
// two weeks only come back if there's nothing else (oldest first).
// Rounds are spread across the world (1,500 km apart if possible, then 800, then 300; never
// the same place) and chosen with a random generator seeded by the date, so every player
// gets the same puzzle.
import { placeFromText, countriesNamedIn, norm } from './geocode.js';
import { namesakes } from './aigeo.js';

export const LAUNCH = '2026-12-16';       // Daily #1
export const ROUNDS = 5;
export const MIN_ROUNDS = 3;
// 15 days: late players can finish, and the no-repeats check sees the last 14 days' puzzles
// (YouTube's policies allow storing API data for up to 30 days).
export const DAILY_TTL = 60 * 60 * 24 * 15;
const SPACING_KM = [1500, 800, 300];
const YT_ID = /^[\w-]{11}$/;

// v2 (2026-12-15): stricter fairness and namesake rules. v3 (2026-12-16): no repeats,
// no text-only Shorts. Each bump rebuilds that day's puzzle.
export const DAILY_VERSION = 'v3';
export const dailyKey = (date, version = DAILY_VERSION) => `daily:${version}:${date}`;
export const HISTORY_DAYS = 14;
// Titles typical of text-on-screen Shorts: lyrics, quotes, facts, status clips, edits, rankings.
const TEXTY = /\b(lyrics?|quotes?|facts?|motivation(al)?|status|whatsapp|slideshow|ai[ -]?generated|animation|animated|cartoon|meme|reaction|edit|edits|compilation|ranking|top \d+|tutorial|text|poem|shayari)\b/i;
export const todayUTC = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
export const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
export const puzzleNumber = (date) => Math.round((Date.parse(date) - Date.parse(LAUNCH)) / 86400000) + 1;

/** 0 = creator-set location, 1 = city from tags/description, -1 = not fair. */
export function fairTier(r) {
  if (!r || !YT_ID.test(r.id || '') || !r.place) return -1;
  if (!Number.isFinite(r.place.lat) || !Number.isFinite(r.place.lon)) return -1;
  const tier = r.place.precision === 'exact' ? 0
    : (r.place.precision === 'ai' || r.place.precision === 'place') && r.place.level === 'city' ? 1 : -1;
  if (tier < 0) return -1;
  if (TEXTY.test(String(r.title || ''))) return -1;
  if (placeFromText(String(r.title || ''))) return -1;
  // Any place named in the title, in any case ("ate this in sydney"), gives the answer away,
  // or contradicts it.
  if (countriesNamedIn(r.title).size) return -1;
  if (tier === 1) {
    const name = String(r.place.label || '').split(',')[0];
    // Older cached results have no `confirmed` flag: then any namesake disqualifies.
    if (r.place.confirmed === false || (r.place.confirmed === undefined && namesakes(name, r.place.cc).length)) return -1;
  }
  // Also reject titles naming the city in lowercase ("pov: 3am in tokyo") or the AI's evidence,
  // compared as whole words.
  const words = (t) => ` ${norm(String(t)).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  const title = words(r.title || '');
  const city = String(r.place.label || '').replace(/^Near /, '').split(',')[0];
  if (city.length >= 3 && city !== 'Pinned location' && title.includes(words(city))) return -1;
  if (r.place.evidence && title.includes(words(r.place.evidence))) return -1;
  return tier;
}

export const isFair = (r) => fairTier(r) >= 0;

function seeded(str) {
  let h = 2166136261;
  for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => { // mulberry32
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function km(a, b) {
  const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lon - a.lon) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const titleKey = (t) => norm(String(t || '')).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * @param date         'YYYY-MM-DD' (UTC)
 * @param themeResults [{q, results}] from the cached theme maps
 * @param vision       {id: 2|1|0|-1} frame verdicts (vision.js)
 * @param used         Map<id, 'YYYY-MM-DD'> Shorts used in recent puzzles
 * @returns puzzle with answers, or null if there aren't enough fair Shorts yet
 */
export function buildDaily(date, themeResults, { vision = {}, used = new Map() } = {}) {
  const seen = new Set();
  const pool = [];
  for (const { q, results } of themeResults) {
    for (const r of results || []) {
      const tier = fairTier(r);
      if (seen.has(r?.id) || tier < 0 || vision[r.id] === 0) continue;
      seen.add(r.id);
      pool.push({ ...r, theme: q, tier });
    }
  }
  pool.sort((a, b) => (a.id < b.id ? -1 : 1)); // stable order before the seeded shuffle
  const rand = seeded(`shorts-atlas-daily:${date}`);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  // Stable sort, so the shuffle decides within a group:
  //   fresh Shorts first: frame shows a place, then a close-up, then unchecked; within each,
  //   creator-set locations first. Then recently used Shorts, the longest-ago first.
  const visRank = (r) => (vision[r.id] === 2 ? 0 : vision[r.id] === 1 ? 1 : 2);
  const rank = (r) => (used.has(r.id) ? [1, used.get(r.id), 0] : [0, visRank(r), r.tier]);
  pool.sort((a, b) => {
    const x = rank(a); const y = rank(b);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return 0;
  });
  // Fill five rounds at the widest spacing possible: 1,500 km, then 800, then 300.
  // Recently used Shorts only after every spacing has been tried with fresh ones.
  const picked = [];
  for (const group of [pool.filter((r) => !used.has(r.id)), pool.filter((r) => used.has(r.id))]) for (const minKm of SPACING_KM) {
    for (const r of group) {
      if (picked.length === ROUNDS) break;
      if (picked.includes(r)) continue;
      if (picked.some((p) => km(p.place, r.place) < minKm || p.place.label === r.place.label ||
        (p.channel && p.channel === r.channel) || titleKey(p.title) === titleKey(r.title))) continue;
      picked.push(r);
    }
  }
  // Keep the tier order (certain answers first) but not the spacing order.
  picked.sort((a, b) => pool.indexOf(a) - pool.indexOf(b));
  if (picked.length < MIN_ROUNDS) return null;
  return {
    date,
    number: puzzleNumber(date),
    rounds: picked.map((r) => ({
      id: r.id, title: r.title, theme: r.theme,
      lat: Math.round(r.place.lat * 1e4) / 1e4, lon: Math.round(r.place.lon * 1e4) / 1e4,
      label: String(r.place.label || 'Pinned location').replace(/^Near /, ''),
    })),
  };
}

/** What a player gets before guessing: the videos only, never the answers. */
export function publicPuzzle(p) {
  return { date: p.date, number: p.number, rounds: p.rounds.map((r) => ({ id: r.id })) };
}

/** One round's answer, revealed after the guess. */
export function answer(p, round) {
  const r = p.rounds[round];
  return r ? { round, lat: r.lat, lon: r.lon, label: r.label, title: r.title, theme: r.theme } : null;
}
