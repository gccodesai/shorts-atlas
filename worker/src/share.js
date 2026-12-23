// Per-search link-preview tags for share links (/s/<query>). Used by the Pages Function in
// functions/s/; kept here (outside functions/) so it isn't mistaken for a route. Unit-tested.
import { validateQuery } from './guardrails.js';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** The query in a share path, or null. "/s/street%20food" -> "street food". */
export function queryFromPath(pathname) {
  if (!pathname.startsWith('/s/')) return null;
  let raw;
  try { raw = decodeURIComponent(pathname.slice(3).replace(/\+/g, ' ')); } catch { return null; }
  const v = validateQuery(raw);
  return v.ok ? v.query : null;
}

export function shareMeta(query, { site, api }) {
  const path = `/s/${encodeURIComponent(query)}`;
  const title = `Where is the world filming “${query}”?`;
  return {
    title: `${title} · Shorts Atlas`,
    'og:title': title,
    description: `See YouTube Shorts about “${query}” on a world map, placed by an AI that must quote its evidence.`,
    'og:url': `${site}${path}`,
    'og:image': `${api}/api/card?q=${encodeURIComponent(query)}`,
    'og:image:height': '630',
    'og:image:alt': `World map of where YouTube Shorts about “${query}” were filmed`,
  };
}

/** Swap the values of the page's own meta tags (we control index.html, so exact patterns are safe). */
export function applyMeta(html, meta) {
  let out = html.replace(/<title>[^<]*<\/title>/, `<title>${esc(meta.title)}</title>`);
  out = out.replace(/(<meta name="description" content=")[^"]*(")/, `$1${esc(meta.description)}$2`);
  out = out.replace(/(<meta property="og:description" content=")[^"]*(")/, `$1${esc(meta.description)}$2`);
  for (const key of ['og:title', 'og:url', 'og:image', 'og:image:height', 'og:image:alt']) {
    const re = new RegExp(`(<meta property="${key.replace(/[:]/g, '\\:')}" content=")[^"]*(")`);
    out = out.replace(re, `$1${esc(meta[key])}$2`);
  }
  return out;
}

// ---------- daily results: /d/<date>/<code> ----------
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CODE = /^[A-Za-z0-9_-]{6,48}$/;

/** {date, code} from a daily-result share path, or null. */
export function dailyFromPath(pathname) {
  const m = /^\/d\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
  if (!m || !DATE.test(m[1]) || !CODE.test(m[2])) return null;
  return { date: m[1], code: m[2] };
}

export function dailyShareMeta({ date, code }, { site, api }) {
  const title = 'Shorts Atlas Daily: where was this filmed?';
  return {
    title: `${title} · Shorts Atlas`,
    'og:title': 'Can you beat my score? Shorts Atlas Daily',
    description: 'Five YouTube Shorts a day. Watch each one, guess on the map where it was filmed, and beat my score.',
    'og:url': `${site}/d/${date}/${code}`,
    'og:image': `${api}/api/daily/card?date=${date}&g=${code}`,
    'og:image:height': '630',
    'og:image:alt': 'A Shorts Atlas Daily score with a coloured row, one square per round',
  };
}
