"""Draws the NairaRail app icons (PNG) into public/. Run: pnpm icons"""
from PIL import Image, ImageDraw
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "public"
BG, GREEN = (11, 11, 11), (0, 212, 55)


def icon(size: int, padding: float) -> Image.Image:
    img = Image.new("RGB", (size, size), BG)
    d = ImageDraw.Draw(img)
    p = size * padding
    w = (size - 2 * p)
    # Two rails and a naira-style crossbar: an "N" running on rails.
    rail = w * 0.12
    d.rectangle([p, p, p + rail, size - p], fill=GREEN)
    d.rectangle([size - p - rail, p, size - p, size - p], fill=GREEN)
    d.polygon([(p, p), (p + rail * 1.6, p), (size - p, size - p), (size - p - rail * 1.6, size - p)], fill=GREEN)
    bar = w * 0.07
    for y in (0.40, 0.58):
        cy = p + w * y
        d.rectangle([p - rail * 0.6, cy, size - p + rail * 0.6, cy + bar], fill=GREEN)
    return img


OUT.mkdir(exist_ok=True)
icon(192, 0.22).save(OUT / "icon-192.png")
icon(512, 0.22).save(OUT / "icon-512.png")
icon(512, 0.30).save(OUT / "icon-maskable-512.png")
icon(180, 0.20).save(OUT / "apple-touch-icon.png")
print("icons written to", OUT)
