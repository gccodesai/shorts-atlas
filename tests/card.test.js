import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { renderCard, crc32, adler32, adler32Combine, project, fitQuery } from '../worker/src/card.js';
import { CARD } from '../worker/src/card-assets.js';
import { handle } from '../worker/src/index.js';
import { queryFromPath, shareMeta, applyMeta } from '../worker/src/share.js';
import { onRequestGet } from '../functions/s/[[path]].js';

const W = CARD.w, H = CARD.h;

function parsePng(png) {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks = {};
  for (let o = 8; o < png.length;) {
    const len = dv.getUint32(o);
    const type = String.fromCharCode(...png.subarray(o + 4, o + 8));
    const body = png.subarray(o + 8, o + 8 + len);
    assert.equal(dv.getUint32(o + 8 + len), crc32(png.subarray(o + 4, o + 8 + len)), `${type} CRC`);
    chunks[type] = body;
    o += 12 + len;
  }
  const ihdr = new DataView(chunks.IHDR.buffer, chunks.IHDR.byteOffset);
  const raw = inflateSync(chunks.IDAT); // node's zlib checks the stream and the Adler-32
  return { w: ihdr.getUint32(0), h: ihdr.getUint32(4), raw, palette: chunks.PLTE };
}
const pixel = (raw, x, y) => raw[y * (W + 1) + 1 + x];

const results = [
  { id: 'a', place: { lat: 35.68, lon: 139.69, precision: 'exact' } },   // Tokyo
  { id: 'b', place: { lat: 48.86, lon: 2.35, precision: 'ai' } },        // Paris
  { id: 'c', place: { lat: -14.2, lon: -51.9, precision: 'country' } },  // Brazil
  { id: 'd', place: null },
];

test('renders a valid 1200x630 palette PNG that any zlib can read', async () => {
  const png = await renderCard('street food', results);
  const { w, h, raw, palette } = parsePng(png);
  assert.deepEqual([w, h], [1200, 630]);
  assert.equal(raw.length, H * (W + 1));
  assert.equal(palette.length, 768);
  assert.ok(png.length < 300 * 1024, 'small enough for WhatsApp previews');
});

test('pins land where they belong, in the colour of their precision', async () => {
  const { raw } = parsePng(await renderCard('street food', results));
  const inRamp = (idx, starts) => starts.some((s) => idx >= s + 12 && idx <= s + 15);
  const at = (r) => { const [x, y] = project(r.place.lon, r.place.lat); return pixel(raw, Math.floor(x), Math.floor(y)); };
  assert.ok(inRamp(at(results[0]), CARD.starts.ink), 'exact = ink');
  assert.ok(inRamp(at(results[1]), CARD.starts.violet), 'AI = violet');
  assert.ok(inRamp(at(results[2]), CARD.starts.muted), 'country = grey');
});

test('untouched strips are copied from the background byte for byte', async () => {
  const { raw } = parsePng(await renderCard('street food', []));
  const rle = Buffer.from(CARD.rle, 'base64');
  const y = H - 1; // bottom row: no text, no pins
  const row = [];
  for (let i = CARD.rowOff[y]; i < CARD.rowOff[y + 1]; i += 2) for (let k = 0; k < rle[i + 1]; k++) row.push(rle[i]);
  assert.deepEqual([...raw.subarray(y * (W + 1) + 1, (y + 1) * (W + 1))], row);
});

test('the search text is drawn; long ones shrink or are cut; other scripts get a fallback line', async () => {
  assert.equal(fitQuery('street food').key, 'q1');
  assert.equal(fitQuery('A really long song title that will not fit on one line at all, not even at the smaller size').text.endsWith('…?'), true);
  assert.equal(fitQuery('東京'), null);
  const band = (raw) => { let n = 0; for (let y = 150; y < 230; y++) for (let x = 0; x < W; x++) { const p = pixel(raw, x, y); if (p >= CARD.starts.query && p < CARD.starts.query + 16) n++; } return n; };
  assert.ok(band(parsePng(await renderCard('street food', null)).raw) > 1000);
  assert.ok(band(parsePng(await renderCard('東京', null)).raw) > 1000, '"right now?"');
});

test('Adler-32 combine matches a direct checksum', () => {
  const a = new Uint8Array(70000).map((_, i) => (i * 7) & 255);
  const b = new Uint8Array(12345).map((_, i) => (i * 13) & 255);
  const ab = new Uint8Array(a.length + b.length); ab.set(a); ab.set(b, a.length);
  assert.equal(adler32Combine(adler32(a), adler32(b), b.length), adler32(ab));
  assert.equal(adler32Combine(1, adler32(b), b.length), adler32(b));
});

test("warm render stays well inside the free plan's CPU budget", async () => {
  const many = Array.from({ length: 50 }, (_, i) => ({ place: { lat: -40 + (i * 13) % 100, lon: -170 + (i * 37) % 340, precision: 'exact' } }));
  for (let i = 0; i < 5; i++) await renderCard('warm up', many);
  const times = [];
  for (let i = 0; i < 15; i++) {
    const t = process.cpuUsage();
    await renderCard(`street food ${i}`, many);
    const d = process.cpuUsage(t);
    times.push((d.user + d.system) / 1000);
  }
  times.sort((x, y) => x - y);
  const median = times[7];
  console.log(`card render CPU, median of 15: ${median.toFixed(1)} ms`);
  assert.ok(median < 10, `median ${median} ms`); // typically ~3-4 ms; generous for slow CI machines
});

// ---------- /api/card ----------

function memoryCache() {
  const store = new Map();
  return { store, match: async (r) => store.get(r.url)?.clone(), put: async (r, res) => { store.set(r.url, res); }, delete: async (r) => store.delete(r.url) };
}
const ENV = { ALLOWED_ORIGINS: 'https://shorts-atlas.pages.dev', YOUTUBE_API_KEY: 'k' };
const ctx = () => { const p = []; return { waitUntil: (x) => p.push(x), done: () => Promise.all(p) }; };

test('GET /api/card draws pins from cached results and never calls YouTube', async () => {
  const kv = new Map();
  const kvApi = { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => { kv.set(k, v); } };
  let calls = 0;
  const fetch = async () => { calls++; throw new Error('no network'); };
  // seed the shared cache the way a search would
  const { searchKey } = await import('../worker/src/store.js');
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('snow\n')))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await kvApi.put(searchKey(hash), JSON.stringify({ query: 'snow', results }));
  const cache = memoryCache();
  const c = ctx();
  const res = await handle(new Request('https://api.example/api/card?q=Snow'), ENV, c, { cache, kv: kvApi, fetch });
  await c.done();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'image/png');
  const { raw } = parsePng(new Uint8Array(await res.arrayBuffer()));
  const [x, y] = project(139.69, 35.68);
  assert.ok(pixel(raw, Math.floor(x), Math.floor(y)) >= 160, 'Tokyo pin drawn');
  assert.equal(calls, 0);
  assert.ok([...cache.store.keys()].some((k) => k.includes('/card/')), 'cached for the next crawler');
});

test('GET /api/card with an unsafe or missing query still returns a generic card', async () => {
  for (const q of ['', 'me@example.com', '<script>']) {
    const res = await handle(new Request(`https://api.example/api/card?q=${encodeURIComponent(q)}`), ENV, ctx(), { cache: memoryCache(), kv: null });
    assert.equal(res.status, 200, q);
    assert.equal(res.headers.get('Content-Type'), 'image/png');
  }
});

// ---------- share links ----------

test('share paths: decoded, validated, and unsafe ones rejected', () => {
  assert.equal(queryFromPath('/s/street%20food'), 'street food');
  assert.equal(queryFromPath('/s/street+food'), 'street food');
  assert.equal(queryFromPath('/s/AC%2FDC'), 'AC/DC');
  assert.equal(queryFromPath('/s/%E6%9D%B1%E4%BA%AC'), '東京');
  for (const bad of ['/s/', '/s/%E0%A4%A', '/s/me%40example.com', '/s/%3Cscript%3E', '/x/snow']) assert.equal(queryFromPath(bad), null, bad);
});

test("share pages carry this search's title and card, safely escaped", () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const meta = shareMeta("Don't Stop Me Now", { site: 'https://shorts-atlas.pages.dev', api: 'https://api.example' });
  const out = applyMeta(html, meta);
  assert.match(out, /<title>Where is the world filming “Don&#39;t Stop Me Now”\? · Shorts Atlas<\/title>/);
  assert.ok(out.includes('<meta property="og:image" content="https://api.example/api/card?q=Don&#39;t%20Stop%20Me%20Now">'));
  assert.match(out, /<meta property="og:url" content="https:\/\/shorts-atlas.pages.dev\/s\/Don&#39;t%20Stop%20Me%20Now">/);
  assert.match(out, /<meta property="og:image:height" content="630">/);
  // every replaced tag is still exactly one tag
  for (const k of ['og:title', 'og:url', 'og:image', 'og:description']) assert.equal(out.split(`property="${k}"`).length, 2, k);
});

test('the Pages Function serves index.html with swapped tags, or the plain page for a bad path', async () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const env = { ASSETS: { fetch: async () => new Response(html, { headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'self'" } }) } };
  const ok = await onRequestGet({ request: new Request('https://shorts-atlas.pages.dev/s/snow'), env });
  const body = await ok.text();
  assert.match(body, /og:title" content="Where is the world filming “snow”\?"/);
  assert.equal(ok.headers.get('Content-Security-Policy'), "default-src 'self'", 'security headers kept');
  const bad = await onRequestGet({ request: new Request('https://shorts-atlas.pages.dev/s/%3Cscript%3E'), env });
  assert.equal(await bad.text(), html);
});
