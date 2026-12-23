// Share-card renderer: a 1200x630 PNG of one search's map, for link previews.
//
// Link previews (LinkedIn, X, WhatsApp, Slack) need a raster image, and the free Workers
// plan allows 10 ms of CPU per request, so there is no image library here. Everything
// static was pre-rendered by scripts/build-card-assets.py into an 8-bit palette image,
// pre-compressed in strips of 8 rows. Per request we decode only the strips we draw on,
// stamp the search text and pins with pre-built colour ramps, re-encode just those strips
// with a small deflate encoder (run lengths + fixed Huffman codes, which suits flat
// colour rows) and copy every other strip's compressed bytes unchanged. No dependencies.
import { CARD } from './card-assets.js';
import { DAILY_CARD } from './card-assets-daily.js';

const LEVELS = 15; // 16-step blend ramps: level 0 = background, 15 = full colour

// A plain loop: ~10x faster than Uint8Array.from(atob(s), fn), which matters on a cold start.
function fromB64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Decoded assets per card design (the search card, the daily-results card).
const decoded = new Map();
function assets(C) {
  let a = decoded.get(C);
  if (!a) {
    a = {
      C,
      glyphs: fromB64(C.glyphs),
      glyphCache: new Map(),
      palette: fromB64(C.palette),
      baseClass: fromB64(C.baseClass),
      segs: fromB64(C.segs),
      rle: fromB64(C.rle),
      rampOf: rampIndex(C),
    };
    decoded.set(C, a);
  }
  return a;
}

/** One glyph's coverage levels (0-15), decoded from run lengths on first use. */
function glyph(a, fontKey, ch) {
  const key = fontKey + ch;
  let g = a.glyphCache.get(key);
  if (g) return g;
  const [w, h, , , , off, len] = a.C.fonts[fontKey][ch];
  g = new Uint8Array(w * h);
  for (let i = off, o = 0; i < off + len; i += 2) { g.fill(a.glyphs[i], o, o + a.glyphs[i + 1]); o += a.glyphs[i + 1]; }
  a.glyphCache.set(key, g);
  return g;
}

/** The card's pixels, decoded from the background one 8-row strip at a time, on first touch. */
class Canvas {
  constructor(a) {
    const C = a.C;
    this.a = a;
    this.px = new Uint8Array(C.w * C.h);
    this.touched = new Uint8Array(Math.ceil(C.h / C.band));
  }
  touch(y) {
    const C = this.a.C;
    const b = (y / C.band) | 0;
    if (this.touched[b]) return;
    this.touched[b] = 1;
    const { rle } = this.a;
    for (let row = b * C.band, end = Math.min(C.h, row + C.band); row < end; row++) {
      let o = row * C.w;
      for (let i = C.rowOff[row], stop = C.rowOff[row + 1]; i < stop; i += 2) {
        this.px.fill(rle[i], o, o + rle[i + 1]);
        o += rle[i + 1];
      }
    }
  }
}

/** Width in px of text in one of the pre-rendered fonts, or null if a character is missing. */
export function measure(fontKey, text, C = CARD) {
  const f = C.fonts[fontKey];
  let w = 0;
  for (const ch of text) {
    const g = f[ch];
    if (!g) return null;
    w += g[4];
  }
  return w;
}

function drawText(cv, fontKey, text, x, baseline, rampStart) {
  const { a, px } = cv;
  const C = a.C;
  const f = C.fonts[fontKey];
  const { w: W } = C;
  let pen = x;
  for (const ch of text) {
    const [gw, gh, ox, oy, adv] = f[ch];
    const cover = glyph(a, fontKey, ch);
    const x0 = Math.round(pen + ox);
    const y0 = baseline + oy;
    for (let gy = 0; gy < gh; gy++) {
      const y = y0 + gy;
      if (y < 0 || y >= C.map.y0) continue; // text lives in the top band only
      cv.touch(y);
      const row = y * W;
      const src = gy * gw;
      for (let gx = 0; gx < gw; gx++) {
        const level = cover[src + gx];
        if (!level) continue;
        const x1 = x0 + gx;
        if (x1 < 0 || x1 >= W) continue;
        const cur = px[row + x1];
        const curLevel = cur >= rampStart && cur < rampStart + 16 ? cur - rampStart : 0;
        if (level > curLevel) px[row + x1] = rampStart + level;
      }
    }
    pen += adv;
  }
}

const PIN_COLOUR = { exact: 'ink', place: 'ink', ai: 'violet', country: 'muted' };
function rampIndex(C) {
  // palette index -> {colour, cls, level} for indexes inside the pin ramps
  const m = new Map();
  for (const [colour, starts] of Object.entries(C.starts)) {
    if (!Array.isArray(starts)) continue;
    const [ocean, land] = starts;
    for (let l = 0; l < 16; l++) {
      m.set(ocean + l, { colour, cls: 0, level: l });
      m.set(land + l, { colour, cls: 1, level: l });
    }
  }
  return m;
}

// The brand dot in the text band, drawn at render time so its coral is exact (the 128-colour
// background palette has no room for a 10 px dot). Uses the query ramp: coral over paper.
function drawBrandDot(cv, x, y, r) {
  const C = cv.a.C;
  const start = C.starts.query;
  for (let yy = Math.floor(y - r - 1); yy <= Math.ceil(y + r + 1); yy++) {
    cv.touch(yy);
    for (let xx = Math.floor(x - r - 1); xx <= Math.ceil(x + r + 1); xx++) {
      const cover = Math.min(1, Math.max(0, r + 0.5 - Math.hypot(xx + 0.5 - x, yy + 0.5 - y)));
      const level = Math.round(cover * LEVELS);
      if (level) cv.px[yy * C.w + xx] = start + level;
    }
  }
}

function drawPin(cv, x, y, colour, r = 5.5) {
  const { a, px } = cv;
  const { w: W, map } = a.C;
  const [oceanStart, landStart] = a.C.starts[colour];
  for (let yy = Math.floor(y - r - 1); yy <= Math.ceil(y + r + 1); yy++) {
    if (yy < map.y0 + 4 || yy >= map.y1 - 4) continue; // stay inside the map frame
    cv.touch(yy);
    for (let xx = Math.floor(x - r - 1); xx <= Math.ceil(x + r + 1); xx++) {
      if (xx < map.xMin || xx >= map.xMax) continue;
      const d = Math.hypot(xx + 0.5 - x, yy + 0.5 - y);
      const cover = Math.min(1, Math.max(0, r + 0.5 - d));
      const level = Math.round(cover * LEVELS);
      if (!level) continue;
      const i = yy * W + xx;
      const cur = px[i];
      let cls;
      let curLevel = 0;
      if (cur < 128) cls = a.baseClass[cur];
      else {
        const info = a.rampOf.get(cur);
        cls = info ? info.cls : 1;
        if (info && info.colour === colour) curLevel = info.level;
        else if (info && level < 8) continue; // keep the pin already drawn underneath
      }
      px[i] = (cls ? landStart : oceanStart) + Math.max(level, curLevel);
    }
  }
}

export function project(lon, lat, C = CARD) {
  const { map } = C;
  return [map.x0 + (lon + 180) * map.s, map.y0 + (map.lat0 - lat) * map.s];
}

/** Fit “query?” into the line: big font, else smaller, else truncated with an ellipsis. */
export function fitQuery(query) {
  const max = CARD.query.maxW;
  for (const key of ['q1', 'q2']) {
    const t = `${query}?`;
    const w = measure(key, t);
    if (w === null) return null; // a character we have no glyph for (e.g. 東京): no text line
    if (w <= max) return { key, text: t };
  }
  const chars = [...query];
  while (chars.length > 1) {
    chars.pop();
    const t = `${chars.join('').trimEnd()}…?`;
    if (measure('q2', t) <= max) return { key: 'q2', text: t };
  }
  return null;
}

/**
 * @param query    the (validated) search text
 * @param results  cached search results, or null if this search isn't cached
 * @returns Uint8Array PNG
 */
export async function renderCard(query, results) {
  const cv = new Canvas(assets(CARD));

  // A query in a script we have no glyphs for (e.g. 東京) still gets a complete headline.
  drawBrandDot(cv, CARD.brandDot.x, CARD.brandDot.y, CARD.brandDot.r);
  const fitted = (query && fitQuery(query)) || { key: 'q1', text: 'right now?' };
  drawText(cv, fitted.key, fitted.text, CARD.query.x, CARD.query.baseline, CARD.starts.query);

  const placed = (results || []).filter((r) => r?.place && Number.isFinite(r.place.lat) && Number.isFinite(r.place.lon));
  const stats = results?.length ? `${results.length} Shorts · ${placed.length} on the map` : 'Explore it on the map';
  const sw = measure('s', stats);
  if (sw !== null) drawText(cv, 's', stats, CARD.stats.right - sw, CARD.stats.baseline, CARD.starts.stats);

  // Country-level pins first, so exact and AI pins sit on top.
  const order = { country: 0, place: 1, ai: 2, exact: 3 };
  for (const r of placed.sort((p, q) => (order[p.place.precision] ?? 1) - (order[q.place.precision] ?? 1))) {
    const [x, y] = project(r.place.lon, r.place.lat);
    drawPin(cv, x, y, PIN_COLOUR[r.place.precision] || 'ink');
  }
  return encodePng(cv);
}

// A filled square in the text band (the daily card's result row), in a pin colour's
// paper ramp, with softly anti-aliased corners.
function drawSquare(cv, x, y, size, colour, radius = 6) {
  const C = cv.a.C;
  const start = C.starts[colour][0];
  for (let yy = Math.floor(y); yy < Math.ceil(y + size); yy++) {
    if (yy < 0 || yy >= C.map.y0) continue;
    cv.touch(yy);
    for (let xx = Math.floor(x); xx < Math.ceil(x + size); xx++) {
      // distance outside the rounded rectangle, for anti-aliased corners
      const dx = Math.max(x + radius - (xx + 0.5), 0, xx + 0.5 - (x + size - radius));
      const dy = Math.max(y + radius - (yy + 0.5), 0, yy + 0.5 - (y + size - radius));
      const cover = Math.min(1, Math.max(0, radius + 0.5 - Math.hypot(dx, dy)));
      const level = Math.round(cover * LEVELS);
      if (level) cv.px[yy * C.w + xx] = start + level;
    }
  }
}

export const BAND_COLOUR = ['green', 'yellow', 'orange', 'red']; // same bands as the emoji grid

/**
 * The daily-results card: spoiler-free (the player's guesses, coloured by how close they
 * were, never the answers), so it can be shared on the day.
 * @param r {number, dateLabel, total, max, rounds: [{band: 0..3, guess: {lat, lon} | null}]}
 * @returns Uint8Array PNG
 */
export async function renderDailyCard(r) {
  const C = DAILY_CARD;
  const cv = new Canvas(assets(C));
  drawBrandDot(cv, C.brandDot.x, C.brandDot.y, C.brandDot.r);
  const score = `${r.total.toLocaleString('en-US')} / ${r.max.toLocaleString('en-US')}`;
  drawText(cv, 'q1', score, C.score.x, C.score.baseline, C.starts.query);
  const sw = measure('q1', score, C) || 0;
  const size = C.squares.size;
  let x = C.score.x + sw + C.squares.gapAfterScore;
  for (const round of r.rounds) {
    drawSquare(cv, x, C.squares.y, size, BAND_COLOUR[round.band] || 'red');
    x += size + C.squares.gap;
  }
  const stats = `Daily #${r.number} · ${r.dateLabel}`;
  const tw = measure('s', stats, C);
  if (tw !== null) drawText(cv, 's', stats, C.stats.right - tw, C.stats.baseline, C.starts.stats);
  for (const round of r.rounds) {
    if (!round.guess) continue;
    const [px, py] = project(round.guess.lon, round.guess.lat, C);
    drawPin(cv, px, py, BAND_COLOUR[round.band] || 'red', 9);
  }
  return encodePng(cv);
}

function encodePng(cv) {
  const C = cv.a.C;
  const { w: W, h: H, band: B } = C;
  const z = new BitWriter(64 * 1024);
  z.bytes(Uint8Array.of(0x78, 0x01)); // zlib header
  let adler = 1;
  const raw = new Uint8Array(B * (W + 1));
  for (let b = 0; b * B < H; b++) {
    const rows = Math.min(B, H - b * B);
    const len = rows * (W + 1);
    let bandAdler;
    if (cv.touched[b]) {
      for (let r = 0; r < rows; r++) {
        raw[r * (W + 1)] = 0; // PNG filter: none
        raw.set(cv.px.subarray((b * B + r) * W, (b * B + r + 1) * W), r * (W + 1) + 1);
      }
      const view = raw.subarray(0, len);
      deflateFixed(z, view);
      bandAdler = adler32(view);
    } else {
      z.bytes(cv.a.segs.subarray(C.segOff[b], C.segOff[b + 1]));
      bandAdler = C.adler[b];
    }
    adler = adler32Combine(adler, bandAdler, len);
  }
  z.bytes(Uint8Array.of(0x03, 0x00)); // empty final block (fixed Huffman, end-of-block)
  z.u32(adler);
  const idat = z.done();

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W);
  dv.setUint32(4, H);
  ihdr.set([8, 3, 0, 0, 0], 8); // 8-bit, palette, deflate, no filter method, no interlace
  return concat([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', ihdr), chunk('PLTE', cv.a.palette), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0)),
  ]);
}

// ---------- a minimal deflate encoder (RFC 1951): fixed Huffman codes, distance-1 runs ----------

class BitWriter {
  constructor(size) { this.buf = new Uint8Array(size); this.n = 0; this.bits = 0; this.count = 0; }
  grow(extra) {
    if (this.n + extra <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.n + extra));
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }
  write(value, len) { // LSB first
    this.bits |= value << this.count;
    this.count += len;
    while (this.count >= 8) {
      if (this.n >= this.buf.length) this.grow(1);
      this.buf[this.n++] = this.bits & 0xff;
      this.bits >>>= 8;
      this.count -= 8;
    }
  }
  align() { if (this.count > 0) this.write(0, 8 - this.count); }
  bytes(arr) { this.grow(arr.length); this.buf.set(arr, this.n); this.n += arr.length; }
  u32(v) { this.bytes(Uint8Array.of(v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255)); }
  done() { return this.buf.subarray(0, this.n); }
}

const rev = (code, len) => { let r = 0; for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>= 1; } return r; };
// Fixed literal/length codes, pre-reversed for LSB-first output.
const LIT_CODE = new Uint16Array(288);
const LIT_LEN = new Uint8Array(288);
for (let s = 0; s < 288; s++) {
  const [code, len] = s < 144 ? [0x30 + s, 8] : s < 256 ? [0x190 + s - 144, 9] : s < 280 ? [s - 256, 7] : [0xc0 + s - 280, 8];
  LIT_CODE[s] = rev(code, len);
  LIT_LEN[s] = len;
}
// Match length 3..258 -> length symbol and extra bits.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_SYM = new Uint16Array(259);
for (let i = 0; i < 29; i++) {
  const next = i < 28 ? LEN_BASE[i + 1] : 259;
  for (let l = LEN_BASE[i]; l < next && l <= 258; l++) LEN_SYM[l] = i;
}

/** One non-final fixed-Huffman block for `data`, then an empty stored block to byte-align
 *  (what zlib calls a full flush). Matches only repeat the previous byte (distance 1). */
function deflateFixed(z, data) {
  z.write(0, 1); // BFINAL = 0
  z.write(1, 2); // BTYPE = 01, fixed Huffman
  const n = data.length;
  let i = 0;
  while (i < n) {
    const v = data[i];
    z.write(LIT_CODE[v], LIT_LEN[v]);
    let j = i + 1;
    while (j < n && data[j] === v && j - i <= 258) j++;
    let run = j - i - 1;
    while (run >= 3) {
      const l = Math.min(run, 258);
      const k = LEN_SYM[l];
      z.write(LIT_CODE[257 + k], LIT_LEN[257 + k]);
      if (LEN_EXTRA[k]) z.write(l - LEN_BASE[k], LEN_EXTRA[k]);
      z.write(0, 5); // distance code 0 = distance 1
      run -= l;
    }
    for (; run > 0; run--) z.write(LIT_CODE[v], LIT_LEN[v]);
    i = j;
  }
  z.write(LIT_CODE[256], LIT_LEN[256]); // end of block
  z.write(0, 3); // empty stored block: BFINAL = 0, BTYPE = 00 ...
  z.align();
  z.bytes(Uint8Array.of(0x00, 0x00, 0xff, 0xff)); // ... LEN = 0, NLEN = ~0
}

export function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 3800);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** zlib's adler32_combine: the checksum of A+B from the checksums of A and B. */
export function adler32Combine(a1, a2, len2) {
  const BASE = 65521;
  const rem = len2 % BASE;
  let sum1 = a1 & 0xffff;
  let sum2 = (rem * sum1) % BASE;
  sum1 += (a2 & 0xffff) + BASE - 1;
  sum2 += ((a1 >>> 16) & 0xffff) + ((a2 >>> 16) & 0xffff) + BASE - rem;
  if (sum1 >= BASE) sum1 -= BASE;
  if (sum1 >= BASE) sum1 -= BASE;
  if (sum2 >= BASE * 2) sum2 -= BASE * 2;
  if (sum2 >= BASE) sum2 -= BASE;
  return ((sum2 << 16) | sum1) >>> 0;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
