"""Pre-renders everything static about a share card, once, at build time.

Writes worker/src/card-assets.js (the per-search card) and worker/src/card-assets-daily.js
(the daily-results card), which the Worker uses to draw a 1200x630 PNG per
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

# "Paper" palette, matching the site.
BG = (0xFA, 0xFA, 0xF7)      # page and sea
OCEAN = BG
LAND = (0xEC, 0xE9, 0xE3)
BORDER = (0xD9, 0xD5, 0xCD)  # country borders
FRAME = (0xE8, 0xE5, 0xDF)   # hairline around the map
INK = (0x14, 0x14, 0x14)
CORAL = (0xF0, 0x5A, 0x3B)
MUTED = (0x6E, 0x6A, 0x63)
GREY = (0x8C, 0x87, 0x7E)
VIOLET = (0x5B, 0x4B, 0xDB)
# Daily-results bands, matching the emoji grid (🟩🟨🟧🟥), tuned to read on paper.
GREEN = (0x2F, 0x9E, 0x5B)
YELLOW = (0xE2, 0xB0, 0x10)
ORANGE = (0xF0, 0x8A, 0x24)
RED = (0xD9, 0x3F, 0x2B)

# Map: a rounded box filling the lower card; the world is scaled to the box's width and
# cropped to latitudes 76 N .. ~44 S (where nearly all Shorts are).
BOX = (40, 228, W - 40, H - 40)   # x0, y0, x1, y1
MAP_Y0, MAP_Y1 = BOX[1], BOX[3]
S = (BOX[2] - BOX[0]) / 360.0     # px per degree
LAT0 = 76.0
MAP_X0 = BOX[0]

QUERY = {'x': 56, 'baseline': 198, 'maxW': W - 56 * 2}
STATS = {'right': W - 56, 'baseline': 52}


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


def draw_background(land_geojson, headline):
    img = Image.new('RGB', (W * SS, H * SS), BG)
    d = ImageDraw.Draw(img)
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
    # Keep only the inside of the rounded map box, then draw its hairline frame.
    mask = Image.new('L', img.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([c * SS for c in BOX], radius=20 * SS, fill=255)
    img = Image.composite(img, Image.new('RGB', img.size, BG), mask)
    ImageDraw.Draw(img).rounded_rectangle([c * SS for c in BOX], radius=20 * SS, outline=FRAME, width=SS)
    img = img.resize((W, H), Image.LANCZOS)

    d = ImageDraw.Draw(img)
    d.text((76, 48), headline['brand'], font=font('geist-sans-latin-600-normal.woff2', 19), fill=INK, anchor='ls')
    d.text((54, 128), headline['text'], font=font('geist-sans-latin-500-normal.woff2', 60), fill=INK, anchor='ls')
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


DESIGNS = {
    # The per-search card: 128 background colours, pins in ink / violet / grey.
    'search': {
        'out': 'card-assets.js', 'export': 'CARD',
        'headline': {'brand': 'Shorts Atlas', 'text': 'Where is the world filming'},
        'base_colours': 128, 'pins': [('ink', INK), ('violet', VIOLET), ('muted', GREY)],
        'fonts': ['q1', 'q2', 's', 'f'],
        'extra': {'query': QUERY},
    },
    # The daily-results card: four result colours need more ramps, so 96 background colours.
    'daily': {
        'out': 'card-assets-daily.js', 'export': 'DAILY_CARD',
        'headline': {'brand': 'Shorts Atlas Daily', 'text': 'Where was this filmed?'},
        'base_colours': 96, 'pins': [('green', GREEN), ('yellow', YELLOW), ('orange', ORANGE), ('red', RED)],
        'fonts': ['q1', 's'],
        'extra': {'score': {'x': 56, 'baseline': 198}, 'squares': {'y': 160, 'size': 40, 'gap': 10, 'gapAfterScore': 32}},
    },
}
FONT_SPECS = {'q1': ('geist-sans-latin-500-normal.woff2', 60), 'q2': ('geist-sans-latin-500-normal.woff2', 40),
              's': ('geist-mono-latin-400-normal.woff2', 15), 'f': ('geist-sans-latin-400-normal.woff2', 16)}


def build(land, design):
    rgb = draw_background(land, design['headline'])
    nb = design['base_colours']
    base = rgb.quantize(colors=nb, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    pal = base.getpalette()[:nb * 3]
    pal += [0] * (nb * 3 - len(pal))
    base_pal = [tuple(pal[i * 3:i * 3 + 3]) for i in range(nb)]

    full = base_pal + ramp(BG, CORAL) + ramp(BG, MUTED)
    starts = {'query': nb, 'stats': nb + 16}
    for name, colour in design['pins']:
        starts[name] = [len(full), len(full) + 16]
        full += ramp(OCEAN, colour) + ramp(LAND, colour)
    assert len(full) == 256, len(full)

    # 0 = sits on sea/paper, 1 = on land, borders or anything else: whichever colour is nearer.
    def dist(a, b): return sum((x - y) ** 2 for x, y in zip(a, b))
    base_class = bytes(0 if dist(c, OCEAN) <= dist(c, LAND) else 1 for c in base_pal)

    fonts, glyph_bytes = {}, bytearray()
    for key in design['fonts']:
        meta, data = glyph_set(font(*FONT_SPECS[key]))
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
        'brandDot': {'x': 61, 'y': 41.5, 'r': 5},
        'map': {'x0': MAP_X0, 'y0': MAP_Y0, 'y1': MAP_Y1, 'xMin': BOX[0] + 4, 'xMax': BOX[2] - 4, 's': S, 'lat0': LAT0},
        'stats': STATS, 'starts': starts, **design['extra'],
        'palette': b64(bytes(sum(full, ()))),
        'baseClass': b64(base_class),
        'band': BAND,
        'segs': b64(bytes(seg_bytes)), 'segOff': seg_off, 'adler': adlers,
        'rle': b64(bytes(rle)), 'rowOff': row_off,
        'glyphs': b64(bytes(glyph_bytes)),
        'fonts': fonts,
    }
    out = ROOT / 'worker' / 'src' / design['out']
    out.write_text('// Generated by scripts/build-card-assets.py. Do not edit by hand.\n'
                   f'export const {design["export"]} = {json.dumps(card, ensure_ascii=False, separators=(",", ":"))};\n')
    print(f'wrote {out.relative_to(ROOT)} ({out.stat().st_size // 1024} KB)')


def main(land_path):
    land = json.loads(Path(land_path).read_text())
    for design in DESIGNS.values():
        build(land, design)




if __name__ == '__main__':
    main(sys.argv[1])
