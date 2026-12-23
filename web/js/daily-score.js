// Scoring for the daily game. Pure functions, shared with the tests.
export const MAX_POINTS = 1000;

export function km(a, b) {
  const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lon - a.lon) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 1,000 within 25 km, then a smooth decay: ~790 at 500 km, ~370 at 2,000 km, ~80 at 5,000 km. */
export function points(distanceKm) {
  if (distanceKm <= 25) return MAX_POINTS;
  return Math.round(MAX_POINTS * Math.exp(-(distanceKm - 25) / 2000));
}

export const pts = (n) => `${n.toLocaleString('en-US')} ${n === 1 ? 'point' : 'points'}`;

export function emoji(distanceKm) {
  if (distanceKm <= 250) return '🟩';
  if (distanceKm <= 1000) return '🟨';
  if (distanceKm <= 3000) return '🟧';
  return '🟥';
}

export function formatKm(d) {
  if (d < 1) return 'spot on';
  return `${Math.round(d).toLocaleString('en-US')} km away`;
}

// A finished game's guesses in a share link: latitude and longitude as signed 16-bit
// hundredths of a degree (about 1 km), base64url. Decoded and re-scored by the Worker
// (worker/src/results.js), which draws the link's preview image.
export function encodeGuesses(guesses) {
  const bytes = new Uint8Array(guesses.length * 4);
  const dv = new DataView(bytes.buffer);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0));
  const wrap = (lon) => ((((Number(lon) || 0) + 180) % 360) + 360) % 360 - 180;
  guesses.forEach((g, i) => {
    dv.setInt16(i * 4, Math.round(clamp(g.lat, -90, 90) * 100));
    dv.setInt16(i * 4 + 2, Math.round(clamp(wrap(g.lon), -180, 180) * 100));
  });
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Share of other players with a lower score (percent), from the tally's 21-bucket histogram. */
export function beatShare(scores, total, max) {
  const n = scores.reduce((a, b) => a + b, 0);
  if (n < 6) return null;
  const mine = Math.min(scores.length - 1, Math.floor((total / max) * (scores.length - 1) + 1e-9));
  const below = scores.slice(0, mine).reduce((a, b) => a + b, 0);
  return Math.round(((below + (scores[mine] - 1) / 2) / (n - 1)) * 100);
}

export function shareText(number, rounds, url) {
  const total = rounds.reduce((n, r) => n + r.points, 0);
  return [
    `Shorts Atlas Daily #${number} · ${total.toLocaleString('en-US')}/${(rounds.length * MAX_POINTS).toLocaleString('en-US')}`,
    rounds.map((r) => emoji(r.km)).join(''),
    url,
  ].join('\n');
}
