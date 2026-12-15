// Curated themes for the scheduled "Today's maps" warm-up.
// Picked to be visual, global and safe; each one is checked by the same guardrails as a
// visitor's search. Seasonal themes only run in their months (1 = January).
// To add one: append { q: '...' } (or with months: [...]) and push.
export const THEMES = [
  { q: 'street food' },
  { q: 'night market' },
  { q: 'snow' },
  { q: 'sunrise' },
  { q: 'beach sunset' },
  { q: 'rain' },
  { q: 'northern lights' },
  { q: 'skateboarding' },
  { q: 'street dance' },
  { q: 'surfing' },
  { q: 'football freestyle' },
  { q: 'parkour' },
  { q: 'hiking' },
  { q: 'waterfall' },
  { q: 'volcano' },
  { q: 'desert' },
  { q: 'train journey' },
  { q: 'hot air balloon' },
  { q: 'rooftop view' },
  { q: 'street musician' },
  { q: 'festival' },
  { q: 'wedding dance' },
  { q: 'coffee' },
  { q: 'ramen' },
  { q: 'tacos' },
  { q: 'bubble tea' },
  { q: 'fish market' },
  { q: 'cats' },
  { q: 'lanterns' },
  { q: 'carnival' },
  { q: 'christmas lights', months: [11, 12, 1] },
  { q: 'new year fireworks', months: [12, 1] },
  { q: 'christmas market', months: [11, 12] },
  { q: 'cherry blossom', months: [3, 4] },
  { q: 'monsoon', months: [6, 7, 8, 9] },
  { q: 'autumn leaves', months: [9, 10, 11] },
];

export function themesFor(date) {
  const m = date.getUTCMonth() + 1;
  return THEMES.filter((t) => !t.months || t.months.includes(m));
}

/** The theme to refresh next: never warmed, else the one warmed longest ago. */
export function nextTheme(date, index) {
  const last = new Map((index || []).map((t) => [t.q, Date.parse(t.updatedAt) || 0]));
  const candidates = themesFor(date);
  let best = null;
  let bestAt = Infinity;
  for (const t of candidates) {
    const at = last.has(t.q) ? last.get(t.q) : -1;
    if (at < bestAt) { best = t; bestAt = at; }
  }
  return best;
}
