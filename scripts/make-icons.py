#!/usr/bin/env python3
"""Generates the desktop app icons (build/icon.png for electron-builder, desktop/assets/tray*.png). Needs Pillow."""
from PIL import Image, ImageDraw
import os

ROOT = os.path.join(os.path.dirname(__file__), '..')

def icon(size):
    s = 4  # supersample
    W = size * s
    img = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    grad = Image.new('RGBA', (W, W))
    gd = ImageDraw.Draw(grad)
    a, b = (108, 92, 231), (83, 252, 24)   # purple -> Kick green
    for y in range(W):
        t = y / (W - 1)
        gd.line([(0, y), (W, y)], fill=tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3)) + (255,))
    mask = Image.new('L', (W, W), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, W - 1, W - 1], radius=int(W * 0.22), fill=255)
    img.paste(grad, (0, 0), mask)
    d = ImageDraw.Draw(img)
    u = W / 32
    # lightning bolt (alert) in white with a soft dark outline
    bolt = [(18 * u, 4 * u), (8 * u, 18 * u), (15 * u, 18 * u), (13 * u, 28 * u), (24 * u, 13 * u), (17 * u, 13 * u)]
    d.polygon(bolt, fill=(255, 255, 255, 255), outline=(20, 20, 40, 160))
    return img.resize((size, size), Image.LANCZOS)

icon(512).save(os.path.join(ROOT, 'build', 'icon.png'))
for n, px in (('tray.png', 16), ('tray@2x.png', 32)):
    icon(px).save(os.path.join(ROOT, 'desktop', 'assets', n))
icon(256).save(os.path.join(ROOT, 'desktop', 'assets', 'icon.png'))
print('icons written')
