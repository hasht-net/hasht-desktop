#!/usr/bin/env python3
"""Regenerate macOS template tray PNGs with Pillow (maintainer tool only).

Use the current Hasht silhouette, without the mobile icon's outer padding.
20x18 points leaves a 1pt inset around the 18x16pt mark; @2x is Retina.
Both states have the same dimensions to avoid shifting other menu bar items.
"""

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]


def main():
    with Image.open(ROOT / "build/hasht.icon/Assets/hasht-dark.png") as source:
        alpha = source.convert("RGBA").getchannel("A")
    alpha = alpha.crop(alpha.getbbox())
    for scale in (1, 2):
        # Supersample the dot and its transparent separation from the mark.
        factor = scale * 8
        mask = Image.new("L", (20 * factor, 18 * factor))
        mark = alpha.resize((18 * factor, 16 * factor), Image.Resampling.LANCZOS)
        mask.paste(mark, (factor, factor))
        for unread in (False, True):
            state = mask.copy()
            if unread:
                draw = ImageDraw.Draw(state)
                for radius, fill in ((3.5, 0), (2, 255)):
                    draw.ellipse(tuple(round(value * factor) for value in (
                        17 - radius, 3 - radius, 17 + radius, 3 + radius,
                    )), fill=fill)
            image = Image.new("RGBA", (20 * scale, 18 * scale))
            image.putalpha(state.resize(image.size, Image.Resampling.LANCZOS))
            suffix = "@2x" if scale == 2 else ""
            name = "tray-icon-mac-unreadTemplate" if unread else "tray-icon-macTemplate"
            image.save(ROOT / f"build/{name}{suffix}.png")


if __name__ == "__main__":
    main()
