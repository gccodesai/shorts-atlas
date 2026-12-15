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

export function shareText(number, rounds, url) {
  const total = rounds.reduce((n, r) => n + r.points, 0);
  return [
    `Shorts Atlas Daily #${number} · ${total.toLocaleString('en-US')}/${(rounds.length * MAX_POINTS).toLocaleString('en-US')}`,
    rounds.map((r) => emoji(r.km)).join(''),
    url,
  ].join('\n');
}
