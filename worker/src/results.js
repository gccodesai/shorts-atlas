// Daily results: scoring a finished game on the server, the anonymous "how did everyone
// else do?" tally, and the share link that carries a player's guesses.
//
// Guesses travel in the share link itself (/d/<date>/<code>), so nothing about a player is
// stored to make a card. The server always re-scores guesses against the stored answers,
// so a card or a tally entry can't claim a score the guesses didn't earn.
import { km, points, MAX_POINTS, encodeGuesses } from '../../web/js/daily-score.js';

export { encodeGuesses };

// ---------- guesses <-> share code ----------
// Each guess is two signed 16-bit numbers, latitude and longitude in hundredths of a degree
// (about 1 km), base64url-encoded: 5 guesses = 27 characters.

export function decodeGuesses(code, maxRounds = 9) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{6,48}$/.test(code)) return null;
  let bin;
  try { bin = atob(code.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (code.length % 4)) % 4)); } catch { return null; }
  if (bin.length % 4 || bin.length / 4 > maxRounds) return null;
  const dv = new DataView(Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer);
  const out = [];
  for (let i = 0; i < bin.length; i += 4) {
    const lat = dv.getInt16(i) / 100;
    const lon = dv.getInt16(i + 2) / 100;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    out.push({ lat, lon });
  }
  return out;
}


// ---------- scoring ----------

/** Same bands as the emoji grid: 0 🟩 ≤250 km, 1 🟨 ≤1,000, 2 🟧 ≤3,000, 3 🟥 beyond. */
export function band(distanceKm) {
  return distanceKm <= 250 ? 0 : distanceKm <= 1000 ? 1 : distanceKm <= 3000 ? 2 : 3;
}

/** Re-score a player's guesses against a stored puzzle, or null if they don't fit it. */
export function scoreGuesses(puzzle, guesses) {
  if (!puzzle?.rounds?.length || !Array.isArray(guesses) || guesses.length !== puzzle.rounds.length) return null;
  const rounds = guesses.map((g, i) => {
    const d = km(g, puzzle.rounds[i]);
    return { km: d, points: points(d), band: band(d), guess: g };
  });
  return { rounds, total: rounds.reduce((n, r) => n + r.points, 0), max: rounds.length * MAX_POINTS };
}

// ---------- the anonymous tally ----------
// Per day: how many players, a 21-bucket histogram of score as a share of the maximum
// (0-5%, 5-10% ... 100%), and per round a histogram of distances. No player identifiers.

export const SCORE_BUCKETS = 21;
export const KM_EDGES = [25, 100, 250, 500, 1000, 2000, 3000, 5000, 8000, 12000, Infinity];

export const emptyTally = (rounds) => ({
  n: 0,
  scores: new Array(SCORE_BUCKETS).fill(0),
  rounds: Array.from({ length: rounds }, () => new Array(KM_EDGES.length).fill(0)),
});

export const scoreBucket = (total, max) => Math.min(SCORE_BUCKETS - 1, Math.floor((total / max) * (SCORE_BUCKETS - 1) + 1e-9));
const kmBucket = (d) => KM_EDGES.findIndex((e) => d <= e);

export function addToTally(t, scored) {
  if (t.rounds.length !== scored.rounds.length) return t;
  t.n += 1;
  t.scores[scoreBucket(scored.total, scored.max)] += 1;
  scored.rounds.forEach((r, i) => { t.rounds[i][kmBucket(r.km)] += 1; });
  return t;
}

/**
 * What a player sees: how many played, the score histogram, the share of other players
 * they beat (null until there are at least 5 others), and each round's median distance.
 */
export function summary(t, scored) {
  const median = (hist) => {
    const total = hist.reduce((a, b) => a + b, 0);
    if (!total) return null;
    let seen = 0;
    for (let i = 0; i < hist.length; i++) { seen += hist[i]; if (seen >= total / 2) return KM_EDGES[i]; }
    return null;
  };
  let beat = null;
  if (scored && t.n >= 6) {
    const mine = scoreBucket(scored.total, scored.max);
    const below = t.scores.slice(0, mine).reduce((a, b) => a + b, 0);
    const same = t.scores[mine] - 1; // not counting this player
    beat = Math.round(((below + same / 2) / (t.n - 1)) * 100);
  }
  return {
    players: t.n,
    scores: t.scores,
    you: scored ? scoreBucket(scored.total, scored.max) : null,
    beat,
    medianKm: t.rounds.map(median),
  };
}

// ---------- Durable Object: one per day ----------
// Free plan: SQLite-backed Durable Objects (100k requests a day). Each day's tally deletes
// itself 15 days after its first entry. To stop one browser counting twice by accident, a
// salted hash of the player's IP address is kept in memory only (never written), and
// forgotten when the object goes idle.

export const TALLY_DAYS = 15;

export class DailyStats {
  constructor(ctx) {
    this.ctx = ctx;
    this.seen = new Set();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const body = request.method === 'POST' ? await request.json().catch(() => null) : null;
    const rounds = Number(url.searchParams.get('rounds')) || body?.scored?.rounds?.length || 5;
    let t = (await this.ctx.storage.get('tally')) || emptyTally(rounds);
    if (url.pathname === '/add' && body?.scored) {
      const fresh = !(body.who && this.seen.has(body.who));
      if (fresh) {
        if (body.who) this.seen.add(body.who);
        t = addToTally(t, body.scored);
        await this.ctx.storage.put('tally', t);
        if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + TALLY_DAYS * 86400000);
      }
      return Response.json(summary(t, body.scored));
    }
    return Response.json(summary(t, null));
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
    this.seen.clear();
  }
}
