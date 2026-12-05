#!/usr/bin/env python3
"""Generate og-image.png (1200x630) for Expense Investment.
Demo palette: deep teal/green ground, gold coin medallion, white text.
Tagline contains no pricing formula — the price is a live number only.
"""
from PIL import Image, ImageDraw, ImageFont
import math

W, H = 1200, 630

# --- background: deep teal-green gradient with soft dot grid ---
top = (6, 42, 38)
bot = (10, 94, 84)
img = Image.new("RGB", (W, H))
px = img.load()
for y in range(H):
    t = y / (H - 1)
    r = int(top[0] + (bot[0] - top[0]) * t)
    g = int(top[1] + (bot[1] - top[1]) * t)
    b = int(top[2] + (bot[2] - top[2]) * t)
    for x in range(W):
        px[x, y] = (r, g, b)
d = ImageDraw.Draw(img, "RGBA")
for gx in range(30, W, 46):
    for gy in range(30, H, 46):
        d.ellipse([gx - 2, gy - 2, gx + 2, gy + 2], fill=(255, 255, 255, 18))
# gold diagonal sweep
d.polygon([(760, 0), (1200, 0), (1200, 630), (980, 630)], fill=(242, 169, 0, 26))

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

# --- gold coin medallion (right side) ---
cx, cy, R = 930, 315, 165
# glow
for i, alpha in ((26, 22), (18, 30), (10, 42)):
    d.ellipse([cx - R - i, cy - R - i, cx + R + i, cy + R + i], outline=(242, 169, 0, alpha), width=10)
# coin body: gold disc + inner ring
d.ellipse([cx - R, cy - R, cx + R, cy + R], fill=(242, 169, 0))
d.ellipse([cx - R + 14, cy - R + 14, cx + R - 14, cy + R - 14], outline=(176, 120, 0), width=5)
# shine wedge
d.pieslice([cx - R, cy - R, cx + R, cy + R], start=200, end=290, fill=(255, 214, 90))
# XP letters
f_xp = font(120)
d.text((cx, cy), "XP", font=f_xp, fill=(90, 58, 0), anchor="mm")
# small rising arrows above the coin
f_ar = font(64)
d.text((cx, cy - R - 58), "▲ ▲", font=f_ar, fill=(0, 200, 131), anchor="mm")

# --- text (left side) ---
f_kick = font(30)
f_title = font(84)
f_sub = font(34)
d.text((70, 150), "XP TOKEN NETWORK", font=f_kick, fill=(0, 200, 131))
d.text((70, 195), "Expense", font=f_title, fill=(255, 255, 255))
d.text((70, 285), "Investment", font=f_title, fill=(242, 169, 0))
d.text((70, 400), "Trade XP with leverage. Win up to 10x.", font=f_sub, fill=(220, 235, 230))
d.text((70, 445), "Earn 10 XP per referral.", font=f_sub, fill=(220, 235, 230))
# gold rule
d.rectangle([70, 510, 330, 516], fill=(242, 169, 0))
d.text((70, 540), "expense-investment.vercel.app", font=font(28, bold=False), fill=(160, 200, 190))

img.save("public/og-image.png", "PNG")
print("saved public/og-image.png", img.size)
