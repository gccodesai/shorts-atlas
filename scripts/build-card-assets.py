"""Pre-renders everything static about a share card, once, at build time.

Writes worker/src/card-assets.js, which the Worker uses to draw a 1200x630 PNG per
search in a few milliseconds (the free plan allows 10 ms of CPU per request):
  - the background (branding, headline, world map) as an 8-bit palette image,
  - a 256-colour palette: 0-127 for the background, 128-255 as blend ramps for the
    things drawn per request (search text, stats, pins),
  - anti-aliased glyph masks for the per-request text (Latin + Latin-1 + quotes), as
    run-length coded 16-level coverage, decoded only for the characters a card uses,
  - the background pre-compressed in strips of 8 rows (raw deflate, full-flushed so each
    strip stands alone and is byte-aligned) with each strip's Adler-32. Per request the
    Worker re-encodes only the strips it draws on and copies the rest byte for byte,
  - the background as run-length rows, so a strip can be decoded without inflating it.

Usage (from the repo root):
  node scripts/export-land.mjs > /tmp/land.json
  python3 scripts/build-card-assets.py /tmp/land.json
Needs: pip install pillow fonttools brotli
"""
import base64, io, json, sys, zlib
from pathlib import Path
from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
W, H = 1200, 630
SS = 2  # supersampling for the background
BAND = 8  # rows per pre-compressed strip

BG = (0x14, 0x12, 0x10)
OCEAN = (0x1B, 0x18, 0x15)
LAND = (0x2C, 0x26, 0x22)
BORDER = (0x3A, 0x33, 0x2D)
CREAM = (0xF4, 0xEE, 0xE6)
CORAL = (0xFF, 0x6B, 0x4A)
CORAL_LABEL = (0xFF, 0x8A, 0x6E)
MUTED = (0xB5, 0xAB, 0xA0)
LILAC = (0xC4, 0xB5, 0xFD)

# Map window: latitude 80 N to 58 S, centred, filling the lower part of the card.
MAP_Y0, MAP_Y1 = 236, H
LAT0, LAT1 = 80.0, -58.0
S = (MAP_Y1 - MAP_Y0) / (LAT0 - LAT1)          # px per degree
MAP_W = 360 * S
MAP_X0 = (W - MAP_W) / 2

QUERY = {'x': 58, 'baseline': 212, 'maxW': W - 58 * 2}
STATS = {'right': W - 60, 'baseline': 50}


def ttf(woff2):
    f = TTFont(str(woff2))
    f.flavor = None
    buf = io.BytesIO()
    f.save(buf)
    buf.seek(0)
    return buf


FONTS = ROOT / 'web' / 'fonts'
def font(name, size):
    return ImageFont.truetype(ttf(FONTS / name), size)


def project(lon, lat):
    return MAP_X0 + (lon + 180) * S, MAP_Y0 + (LAT0 - lat) * S


def rings(geom):
    if geom['type'] == 'Polygon':
        yield from geom['coordinates']
    elif geom['type'] == 'MultiPolygon':
        for poly in geom['coordinates']:
            yield from poly


def draw_background(land_geojson):
    img = Image.new('RGB', (W * SS, H * SS), BG)
    d = ImageDraw.Draw(img)
    d.rectangle([0, MAP_Y0 * SS, W * SS, H * SS], fill=OCEAN)
    for feat in land_geojson['features']:
        for ring in rings(feat['geometry']):
            lons = [p[0] for p in ring]
            # Rings that cross the antimeridian (Russia, Fiji) are drawn shifted, twice.
            shifts = [0]
            if max(lons) - min(lons) > 270:
                ring = [[p[0] + 360 if p[0] < 0 else p[0], p[1]] for p in ring]
                shifts = [0, -360]
            for sh in shifts:
                pts = [tuple(c * SS for c in project(p[0] + sh, p[1])) for p in ring]
                d.polygon(pts, fill=LAND, outline=BORDER, width=SS)
    d.rectangle([0, 0, W * SS, MAP_Y0 * SS - 1], fill=BG)  # keep the text band clean
    img = img.resize((W, H), Image.LANCZOS)

    d = ImageDraw.Draw(img)
    label = font('inter-latin-600-normal.woff2', 19)
    x = 60
    for ch in 'SHORTS ATLAS':
        d.text((x, 50), ch, font=label, fill=CORAL_LABEL, anchor='ls')
        x += label.getlength(ch) + 2.2
    head = font('bricolage-grotesque-latin-800-normal.woff2', 58)
    d.text((56, 128), 'Where is the world filming', font=head, fill=CREAM, anchor='ls')
    foot = font('inter-latin-500-normal.woff2', 17)
    d.text((W - 60, H - 22), 'shorts-atlas.pages.dev', font=foot, fill=MUTED, anchor='rs')
    return img


def ramp(a, b, n=16):
    return [tuple(round(a[i] + (b[i] - a[i]) * k / (n - 1)) for i in range(3)) for k in range(n)]


CHARS = [chr(c) for c in range(32, 127)] + [chr(c) for c in range(160, 256)] + list('‘’“”–—…')


def glyph_set(f):
    asc, desc = f.getmetrics()
    meta, data = {}, bytearray()
    for ch in CHARS:
        adv = f.getlength(ch)
        canvas = Image.new('L', (int(adv) + 40, asc + desc + 20), 0)
        ImageDraw.Draw(canvas).text((20, asc + 10), ch, font=f, fill=255, anchor='ls')
        box = canvas.getbbox()
        if not box:
            meta[ch] = [0, 0, 0, 0, round(adv * 10) / 10, len(data), 0]
            continue
        g = canvas.crop(box)
        # 16 coverage levels, run-length coded (level, count): tiny, and decoded per glyph on use.
        levels = [round(v * 15 / 255) for v in g.tobytes()]
        rle, i = bytearray(), 0
        while i < len(levels):
            j = i
            while j < len(levels) and levels[j] == levels[i] and j - i < 255:
                j += 1
            rle += bytes([levels[i], j - i])
            i = j
        meta[ch] = [g.width, g.height, box[0] - 20, box[1] - (asc + 10), round(adv * 10) / 10, len(data), len(rle)]
        data += rle
    return meta, data


def main(land_path):
    land = json.loads(Path(land_path).read_text())
    rgb = draw_background(land)
    base = rgb.quantize(colors=128, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    pal = base.getpalette()[:128 * 3]
    pal += [0] * (128 * 3 - len(pal))
    base_pal = [tuple(pal[i * 3:i * 3 + 3]) for i in range(128)]

    ramps = {
        'query': ramp(BG, CORAL), 'stats': ramp(BG, MUTED),
        'coral': [ramp(OCEAN, CORAL), ramp(LAND, CORAL)],
        'lilac': [ramp(OCEAN, LILAC), ramp(LAND, LILAC)],
        'muted': [ramp(OCEAN, MUTED), ramp(LAND, MUTED)],
    }
    full = base_pal + ramps['query'] + ramps['stats']
    for k in ('coral', 'lilac', 'muted'):
        full += ramps[k][0] + ramps[k][1]
    assert len(full) == 256
    starts = {'query': 128, 'stats': 144, 'coral': [160, 176], 'lilac': [192, 208], 'muted': [224, 240]}

    # 0 = sits on ocean (or the dark band), 1 = on land / borders / anything lighter.
    def lum(c): return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
    mid = (lum(OCEAN) + lum(LAND)) / 2
    base_class = bytes(0 if lum(c) < mid else 1 for c in base_pal)

    fonts, glyph_bytes = {}, bytearray()
    for key, name, size in [('q1', 'bricolage-grotesque-latin-800-normal.woff2', 64),
                            ('q2', 'bricolage-grotesque-latin-800-normal.woff2', 42),
                            ('s', 'inter-latin-500-normal.woff2', 21)]:
        meta, data = glyph_set(font(name, size))
        for g in meta.values():
            g[5] += len(glyph_bytes)
        glyph_bytes += data
        fonts[key] = meta

    px = base.tobytes()
    seg_bytes, seg_off, adlers = bytearray(), [], []
    for b0 in range(0, H, BAND):
        raw = b''.join(b'\x00' + px[y * W:(y + 1) * W] for y in range(b0, min(H, b0 + BAND)))
        c = zlib.compressobj(9, zlib.DEFLATED, -15)
        seg_off.append(len(seg_bytes))
        seg_bytes += c.compress(raw) + c.flush(zlib.Z_FULL_FLUSH)
        adlers.append(zlib.adler32(raw))
    seg_off.append(len(seg_bytes))
    rle, row_off = bytearray(), []
    for y in range(H):
        row_off.append(len(rle))
        row, i = px[y * W:(y + 1) * W], 0
        while i < W:
            j = i
            while j < W and row[j] == row[i] and j - i < 255:
                j += 1
            rle += bytes([row[i], j - i])
            i = j
    row_off.append(len(rle))

    b64 = lambda b: base64.b64encode(b).decode()
    card = {
        'w': W, 'h': H,
        'map': {'x0': MAP_X0, 'y0': MAP_Y0, 'y1': MAP_Y1, 's': S, 'lat0': LAT0},
        'query': QUERY, 'stats': STATS, 'starts': starts,
        'palette': b64(bytes(sum(full, ()))),
        'baseClass': b64(base_class),
        'band': BAND,
        'segs': b64(bytes(seg_bytes)), 'segOff': seg_off, 'adler': adlers,
        'rle': b64(bytes(rle)), 'rowOff': row_off,
        'glyphs': b64(bytes(glyph_bytes)),
        'fonts': fonts,
    }
    out = ROOT / 'worker' / 'src' / 'card-assets.js'
    out.write_text('// Generated by scripts/build-card-assets.py. Do not edit by hand.\n'
                   f'export const CARD = {json.dumps(card, ensure_ascii=False, separators=(",", ":"))};\n')
    rgb.save('/tmp/card-base-preview.png')
    print(f'wrote {out.relative_to(ROOT)} ({out.stat().st_size // 1024} KB); preview /tmp/card-base-preview.png')


if __name__ == '__main__':
    main(sys.argv[1])
