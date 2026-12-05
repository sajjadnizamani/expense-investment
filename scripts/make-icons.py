#!/usr/bin/env python3
"""Generate PWA icons for Expense Investment (192x192 and 512x512).
Same gold-coin design as og-image.png: deep teal-green ground, gold coin
medallion with XP letters, small rising arrows. Full-bleed squares —
the launcher mask rounds the corners, so no transparency is used.
"""
from PIL import Image, ImageDraw, ImageFont

TOP = (6, 42, 38)
BOT = (10, 94, 84)


def font(size, bold=True):
    for path in (
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default()


def draw_icon(size, out):
    img = Image.new("RGB", (size, size))
    px = img.load()
    for y in range(size):
        t = y / (size - 1)
        px_r = int(TOP[0] + (BOT[0] - TOP[0]) * t)
        px_g = int(TOP[1] + (BOT[1] - TOP[1]) * t)
        px_b = int(TOP[2] + (BOT[2] - TOP[2]) * t)
        for x in range(size):
            px[x, y] = (px_r, px_g, px_b)
    d = ImageDraw.Draw(img, "RGBA")
    step = max(12, size // 22)
    for gx in range(step, size, step):
        for gy in range(step, size, step):
            r = max(1, size // 256)
            d.ellipse([gx - r, gy - r, gx + r, gy + r], fill=(255, 255, 255, 16))
    # gold diagonal sweep
    d.polygon([(size * 0.62, 0), (size, 0), (size, size), (size * 0.8, size)], fill=(242, 169, 0, 24))

    cx = cy = size // 2
    R = int(size * 0.34)
    # glow rings
    for i, alpha in ((int(size * 0.05), 20), (int(size * 0.035), 28), (int(size * 0.02), 40)):
        d.ellipse([cx - R - i, cy - R - i, cx + R + i, cy + R + i], outline=(242, 169, 0, alpha), width=max(2, size // 64))
    # coin body + inner ring + shine
    d.ellipse([cx - R, cy - R, cx + R, cy + R], fill=(242, 169, 0))
    d.ellipse([cx - R + max(3, size // 36), cy - R + max(3, size // 36),
               cx + R - max(3, size // 36), cy + R - max(3, size // 36)],
              outline=(176, 120, 0), width=max(2, size // 100))
    d.pieslice([cx - R, cy - R, cx + R, cy + R], start=200, end=290, fill=(255, 214, 90))
    # XP letters
    d.text((cx, cy), "XP", font=font(int(size * 0.24)), fill=(90, 58, 0), anchor="mm")
    # rising arrows above the coin
    d.text((cx, cy - R - int(size * 0.09)), "▲", font=font(int(size * 0.12)), fill=(0, 200, 131), anchor="mm")

    img.save(out, "PNG")
    print("saved", out, img.size)


if __name__ == "__main__":
    draw_icon(512, "public/icon-512.png")
    draw_icon(192, "public/icon-192.png")
