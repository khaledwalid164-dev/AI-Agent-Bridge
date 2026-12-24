#!/usr/bin/env python3
"""Render a $0 multi-frame animated GIF storyboard clip using Pillow (not Sora/Veo)."""

import argparse
import math
import textwrap
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont


def render_clip(
    prompt: str,
    out_path: Path,
    width: int = 512,
    height: int = 288,
    frames_count: int = 16,
) -> None:
    clean_prompt = " ".join((prompt or "Visual Storyboard").split())[:180]
    wrapped = textwrap.wrap(clean_prompt, width=38)[:4]
    font_title = ImageFont.load_default()
    frames = []

    for i in range(frames_count):
        t = i / max(1, frames_count - 1)
        img = Image.new("RGB", (width, height), (14, 19, 36))
        draw = ImageDraw.Draw(img)

        # Animated gradient bands
        for y in range(0, height, 6):
            wave = int(20 * math.sin((y / 32.0) + (t * 2 * math.pi)))
            r = max(10, min(255, 18 + wave + int(25 * t)))
            g = max(15, min(255, 28 + int(30 * (1 - t))))
            b = max(30, min(255, 64 + wave))
            draw.rectangle([0, y, width, y + 6], fill=(r, g, b))

        # Moving orb accent
        cx = int(60 + (width - 120) * t)
        cy = int(78 + 18 * math.sin(t * 2 * math.pi))
        draw.ellipse(
            [cx - 22, cy - 22, cx + 22, cy + 22],
            fill=(72, 199, 255),
            outline=(220, 245, 255),
            width=2,
        )

        # Storyboard card
        draw.rounded_rectangle(
            [24, 118, width - 24, height - 42],
            radius=12,
            fill=(10, 14, 28),
            outline=(90, 140, 220),
            width=2,
        )

        y_text = 134
        for line in wrapped:
            draw.text((40, y_text), line, fill=(240, 246, 255), font=font_title)
            y_text += 22

        # Progress bar and honest $0 Pillow label
        bar_w = int((width - 80) * ((i + 1) / frames_count))
        draw.rectangle([40, height - 56, width - 40, height - 48], fill=(35, 48, 75))
        draw.rectangle([40, height - 56, 40 + bar_w, height - 48], fill=(80, 220, 160))

        draw.text(
            (24, height - 28),
            f"$0 Pillow Visual Clip (not Sora/Veo) | Frame {i + 1}/{frames_count}",
            fill=(170, 195, 230),
            font=font_title,
        )
        frames.append(img.convert("P", palette=Image.ADAPTIVE))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    frames[0].save(
        out_path,
        save_all=True,
        append_images=frames[1:],
        duration=140,
        loop=0,
        optimize=True,
    )


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Render a $0 animated GIF visual clip."
    )
    parser.add_argument("--prompt", required=True, help="Visual prompt text")
    parser.add_argument("--out", required=True, help="Output GIF path")
    args = parser.parse_args()
    render_clip(args.prompt, Path(args.out))


if __name__ == "__main__":
    main()
