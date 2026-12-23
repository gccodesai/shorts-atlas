// Cloudflare Pages Function for daily-result share links: /d/<date>/<code>.
// Serves the daily game's page with this result's preview image (drawn by the Worker from
// the guesses in the link) swapped into its meta tags, so the shared link previews as the
// player's score. Visitors land on the daily game itself.
import { dailyFromPath, dailyShareMeta, applyMeta } from '../../worker/src/share.js';

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const page = await env.ASSETS.fetch(new URL('/daily/', url));
  const result = dailyFromPath(url.pathname);
  if (!result || !page.ok) return page;
  const meta = dailyShareMeta(result, {
    site: url.origin,
    api: env.API_ORIGIN || 'https://shorts-atlas-api.gccodesai.workers.dev',
  });
  const headers = new Headers(page.headers); // keeps the security headers from _headers
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'public, max-age=300');
  headers.delete('Content-Length');
  return new Response(applyMeta(await page.text(), meta), { status: 200, headers });
}
