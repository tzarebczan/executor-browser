#!/usr/bin/env python3
"""
Draw the extension's icons: Desk's own mark, with the state as a dot.

The shapes and colours are those of `apps/web/public/icon.svg` in Desk, so that the toolbar, the
panel and Desk show one product. At 16 px the strokes are thicker than in the SVG, because thin ones
turn into a smudge there.

The state is a dot in the lower right corner and never a text badge: Chrome paints a badge across
most of a 16 px icon and hides the mark just when there is something to say.

Run:  uv run --with pillow python design/make-icons.py
"""

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "public" / "icons"
SIZES = (16, 48, 128)
# Drawn larger and scaled down, so that curves stay smooth.
SS = 16

GROUND = (11, 13, 16, 255)
AMBER = (242, 166, 90, 255)
QUIET = (152, 162, 176, 255)

# Mark colour and dot colour. While an agent works the whole tile is lit; while the user is in
# control the dot is a pause sign.
STATES = {
    "off": (QUIET, None),
    "error": (AMBER, (239, 122, 109, 255)),
    "live": (AMBER, (127, 209, 139, 255)),
    "active": (GROUND, None),
    "paused": (QUIET, "pause"),
}


def draw(size: int, state: str | None) -> Image.Image:
    unit = size * SS / 32
    colour, dot = STATES[state] if state else (AMBER, None)
    small = size <= 16
    stroke = 3.4 if small else 2.2
    canvas = Image.new("RGBA", (size * SS, size * SS), (0, 0, 0, 0))
    pen = ImageDraw.Draw(canvas)

    def box(x0, y0, x1, y1):
        return [round(v * unit) for v in (x0, y0, x1, y1)]

    pen.rounded_rectangle(box(0, 0, 32, 32), radius=8 * unit, fill=AMBER if state == "active" else GROUND)
    left, right = (4.4, 27.6) if small else (5, 27)
    top, bottom = (5.6, 21) if small else (7, 22)
    pen.rounded_rectangle(
        box(left, top, right, bottom), radius=3.6 * unit, outline=colour, width=round(stroke * unit)
    )
    pen.rounded_rectangle(
        box(10, 26 - stroke / 2, 22, 26 + stroke / 2), radius=stroke / 2 * unit, fill=colour
    )
    if dot:
        radius, moat = (6.4, 1.8) if small else (5.4, 1.6)
        centre = 32 - radius
        ring = radius + moat
        if dot == "pause":
            # On whole pixels at 16 px, where anything else blurs into one block.
            pen.rectangle(box(20, 18, 32, 32), fill=(0, 0, 0, 0))
            for x in (22, 28):
                pen.rectangle(box(x, 20, x + 4, 32), fill=AMBER)
        else:
            pen.ellipse(
                box(centre - ring, centre - ring, centre + ring, centre + ring), fill=(0, 0, 0, 0)
            )
            pen.ellipse(
                box(centre - radius, centre - radius, centre + radius, centre + radius), fill=dot
            )
    return canvas.resize((size, size), Image.LANCZOS)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for size in SIZES:
        draw(size, None).save(OUT / f"icon{size}.png")
    # Only the toolbar shows a state.
    for state in STATES:
        for size in (16, 48):
            draw(size, state).save(OUT / f"icon{size}-{state}.png")


if __name__ == "__main__":
    main()
