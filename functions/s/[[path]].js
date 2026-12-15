// Cloudflare Pages Function for share links: /s/<query>.
// Crawlers (LinkedIn, X, WhatsApp, Slack) don't run JavaScript, so the page they fetch must
// already carry this search's title and preview image. Serves the normal index.html with
// those meta tags swapped in; the page's own script then runs the search as usual.
// Only /s/* runs this code (see web/_routes.json): ordinary visits stay plain static files.
import { queryFromPath, shareMeta, applyMeta } from '../../worker/src/share.js';

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const page = await env.ASSETS.fetch(new URL('/', url));
  const query = queryFromPath(url.pathname);
  if (!query || !page.ok) return page;
  const meta = shareMeta(query, {
    site: url.origin,
    api: env.API_ORIGIN || 'https://shorts-atlas-api.gccodesai.workers.dev',
  });
  const headers = new Headers(page.headers); // keeps the security headers from _headers
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'public, max-age=300');
  headers.delete('Content-Length');
  return new Response(applyMeta(await page.text(), meta), { status: 200, headers });
}
