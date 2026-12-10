#!/usr/bin/env python3
"""Draw the Rings of Power locations onto the parchment map.

Produces assets/rings-of-power-map.jpg, the overview image on
/rings-of-power-map and that page's share image. It is assembled from the
zoom-1 tile layer (half the base map's resolution), so marker positions are
the same px/py coordinates data.js uses, halved.

    /usr/bin/python3 generate_rop_map.py

Needs PIL, which /usr/bin/python3 has on this machine and the homebrew
python does not. Re-run it when the list below changes; it must stay in step
with ROP_PLACES in build_pages.js.
"""

import pathlib

from PIL import Image, ImageDraw, ImageFilter, ImageFont

TILES = pathlib.Path("tiles/1")
TILE = 256
COLS, ROWS = 15, 9
BASE_W, BASE_H = 7680, 4386             # base-map pixel space used by data.js
OUT = pathlib.Path("assets/rings-of-power-map.jpg")
OUT_W = 1600
QUALITY = 80
FONT = "/System/Library/Fonts/Supplemental/Georgia Bold.ttf"

# (label, px, py, label side, show-only?) in base-map pixels. A show-only place
# has no Tolkien location of its own and is drawn hollow: the Southlands are
# the show's name for the land that became Mordor.
PLACES = [
    ("Forodwaith", 4212, 205, "r", False),
    ("Gundabad", 3842, 447, "r", False),
    ("Greenwood", 4637, 945, "r", False),
    ("Rivendell", 3922, 1096, "l", False),
    ("Lindon", 1872, 1008, "r", False),
    ("Eregion", 3885, 1520, "l", False),
    ("Khazad-dûm", 4000, 1490, "r", False),
    ("Rhûn", 6164, 1684, "r", False),
    ("Barad-dûr", 5613, 2466, "r", False),
    ("Mount Doom", 5440, 2510, "l", False),
    ("Southlands (became Mordor)", 5250, 2760, "r", True),
    ("Pelargir", 4508, 3010, "l", False),
    ("Umbar", 4204, 3995, "r", False),
    ("Númenor", 237, 3780, "r", False),
]


def assemble():
    full = Image.new("RGB", (COLS * TILE, ROWS * TILE))
    for x in range(COLS):
        for y in range(ROWS):
            tile = TILES / str(x) / f"{y}.jpg"
            if tile.exists():
                full.paste(Image.open(tile).convert("RGB"), (x * TILE, y * TILE))
    # crop to the base map's aspect; the tile grid overhangs the bottom edge
    return full.crop((0, 0, BASE_W // 2, BASE_H // 2))


def main():
    img = assemble()
    scale = OUT_W / img.width
    img = img.resize((OUT_W, round(img.height * scale)), Image.LANCZOS)
    # darken slightly so gold markers and labels read against the parchment
    img = Image.blend(img, Image.new("RGB", img.size, (30, 24, 16)), 0.28)

    k = scale / 2                         # base-map pixels -> output pixels
    font = ImageFont.truetype(FONT, 22)
    title_font = ImageFont.truetype(FONT, 30)
    note_font = ImageFont.truetype(FONT, 17)

    # labels get a soft dark halo: draw them on their own layer and blur it
    halo = Image.new("L", img.size, 0)
    hd = ImageDraw.Draw(halo)
    marks = ImageDraw.Draw(img)
    texts = []

    for label, px, py, side, show_only in PLACES:
        x, y = px * k, py * k
        r = 9
        if show_only:
            marks.ellipse((x - r, y - r, x + r, y + r), outline=(232, 217, 176), width=3)
        else:
            marks.ellipse((x - r - 2, y - r - 2, x + r + 2, y + r + 2), fill=(26, 20, 12))
            marks.ellipse((x - r, y - r, x + r, y + r), fill=(214, 170, 72))
        w = font.getlength(label)
        tx = x + 16 if side == "r" else x - 16 - w
        ty = y - 14
        tx = max(8, min(tx, img.width - w - 8))
        hd.text((tx, ty), label, font=font, fill=255, stroke_width=6, stroke_fill=255)
        texts.append((tx, ty, label))

    title = "The Rings of Power on the map of Middle-earth"
    note = "Unofficial · middle-earth-interactive-map.web.app · hollow marker: the show's own region"
    hd.text((24, img.height - 78), title, font=title_font, fill=255, stroke_width=7, stroke_fill=255)
    hd.text((24, img.height - 36), note, font=note_font, fill=255, stroke_width=6, stroke_fill=255)

    halo = halo.filter(ImageFilter.GaussianBlur(4))
    img.paste(Image.new("RGB", img.size, (16, 12, 8)), (0, 0), halo.point(lambda v: int(v * 0.85)))

    d = ImageDraw.Draw(img)
    for tx, ty, label in texts:
        d.text((tx, ty), label, font=font, fill=(240, 226, 186))
    d.text((24, img.height - 78), title, font=title_font, fill=(240, 226, 186))
    d.text((24, img.height - 36), note, font=note_font, fill=(200, 184, 150))

    # redraw markers over the halo layer so they stay crisp
    for label, px, py, side, show_only in PLACES:
        x, y = px * k, py * k
        r = 9
        if show_only:
            d.ellipse((x - r, y - r, x + r, y + r), outline=(232, 217, 176), width=3)
        else:
            d.ellipse((x - r - 2, y - r - 2, x + r + 2, y + r + 2), fill=(26, 20, 12))
            d.ellipse((x - r, y - r, x + r, y + r), fill=(214, 170, 72))

    OUT.parent.mkdir(parents=True, exist_ok=True)
    img.save(OUT, quality=QUALITY, optimize=True, progressive=True)
    print(f"{OUT}  {img.width}x{img.height}  {OUT.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
