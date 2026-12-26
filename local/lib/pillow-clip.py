#!/usr/bin/env python3
"""Render a $0 multi-frame animated GIF storyboard clip using Pillow (not Sora/Veo)."""

import argparse
import math
import os
import tempfile
import textwrap
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont


def _validate_int_range(value: int, name: str, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{name} must be an integer")
    if value < low or value > high:
        raise ValueError(f"{name} must be in [{low}, {high}]")
    return value


def resolve_output_path(
    raw_out: str, out_dir: Path | None = None, *, allow_temp_fallback: bool = True
) -> Path:
    if not isinstance(raw_out, str) or not raw_out.strip() or "\x00" in raw_out:
        raise ValueError("Output path must be a non-empty clean string")
    candidate_in = Path(raw_out.strip())
    if ".." in candidate_in.parts:
        raise ValueError("Path traversal ('..') is not allowed in --out")
    if candidate_in.suffix.lower() != ".gif":
        raise ValueError("Output path must have a .gif suffix")

    base_dir = (out_dir if out_dir is not None else Path.cwd()).resolve(strict=False)
    if candidate_in.is_absolute():
        resolved = candidate_in.resolve(strict=False)
        allowed = [base_dir]
        if allow_temp_fallback and out_dir is None:
            allowed.append(Path(tempfile.gettempdir()).resolve(strict=False))
        if not any(resolved.is_relative_to(root) for root in allowed):
            raise ValueError("Output path escapes allowed output directory")
        return resolved

    resolved = (base_dir / candidate_in).resolve(strict=False)
    if not resolved.is_relative_to(base_dir):
        raise ValueError("Output path escapes allowed output directory")
    return resolved


def render_clip(
    prompt: str,
    out_path: Path,
    width: int = 512,
    height: int = 288,
    frames_count: int = 16,
) -> None:
    width = _validate_int_range(width, "width", 64, 1280)
    height = _validate_int_range(height, "height", 64, 720)
    frames_count = _validate_int_range(frames_count, "frames", 1, 48)
    if out_path.suffix.lower() != ".gif":
        raise ValueError("Output path must have a .gif suffix")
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

        # Moving orb accent (clamped for small dimensions down to 64x64)
        orb_r = max(4, min(22, height // 12, width // 12))
        cx_span = max(0, width - 2 * (orb_r + 8))
        cx = int(orb_r + 8 + cx_span * t)
        cy = int(max(orb_r + 4, height * 0.25 + min(18, height // 16) * math.sin(
            t * 2 * math.pi
        )))
        draw.ellipse(
            [cx - orb_r, cy - orb_r, cx + orb_r, cy + orb_r],
            fill=(72, 199, 255),
            outline=(220, 245, 255),
            width=max(1, min(2, orb_r // 6)),
        )

        # Storyboard card (scales safely across 64..1280 x 64..720)
        pad_x = min(24, max(4, width // 16))
        footer_h = min(36, max(16, height // 6))
        card_top = min(118, max(cy + orb_r + 4, height // 3))
        card_bot = max(card_top + 12, height - footer_h - 6)
        if card_bot > height - 4:
            card_bot = height - 4
            card_top = min(card_top, card_bot - 4)
        draw.rounded_rectangle(
            [pad_x, card_top, max(pad_x + 4, width - pad_x), card_bot],
            radius=min(12, max(2, (card_bot - card_top) // 4)),
            fill=(10, 14, 28),
            outline=(90, 140, 220),
            width=max(1, min(2, width // 128)),
        )

        y_text = card_top + max(4, min(16, (card_bot - card_top) // 8))
        for line in wrapped:
            if y_text + 12 > card_bot - 10:
                break
            draw.text((pad_x + 8, y_text), line, fill=(240, 246, 255), font=font_title)
            y_text += 22

        # Progress bar and honest $0 Pillow label
        bar_y0 = max(card_top + 2, card_bot - 12)
        bar_y1 = min(card_bot - 2, bar_y0 + 6)
        bar_x0 = pad_x + 8
        bar_x1 = max(bar_x0 + 4, width - pad_x - 8)
        bar_w = int((bar_x1 - bar_x0) * ((i + 1) / frames_count))
        draw.rectangle([bar_x0, bar_y0, bar_x1, bar_y1], fill=(35, 48, 75))
        draw.rectangle([bar_x0, bar_y0, bar_x0 + bar_w, bar_y1], fill=(80, 220, 160))

        label_y = max(bar_y1 + 2, height - min(28, footer_h))
        draw.text(
            (pad_x, label_y),
            f"$0 Pillow Visual Clip (not Sora/Veo) | Frame {i + 1}/{frames_count}",
            fill=(170, 195, 230),
            font=font_title,
        )
        frames.append(img.convert("P", palette=Image.ADAPTIVE))

    resolved_out = out_path.resolve(strict=False)
    resolved_out.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=resolved_out.parent, suffix=".gif", delete=False
        ) as tmp_file:
            tmp_path = Path(tmp_file.name)
        frames[0].save(
            tmp_path,
            format="GIF",
            save_all=True,
            append_images=frames[1:],
            duration=140,
            loop=0,
            optimize=True,
        )
        os.replace(tmp_path, resolved_out)
        tmp_path = None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Render a $0 animated GIF visual clip."
    )
    parser.add_argument("--prompt", required=True, help="Visual prompt text")
    parser.add_argument("--out", required=True, help="Output GIF path")
    parser.add_argument("--out-dir", default=None, help="Allowed output directory")
    parser.add_argument("--width", type=int, default=512, help="Width (64..1280)")
    parser.add_argument("--height", type=int, default=288, help="Height (64..720)")
    parser.add_argument("--frames", type=int, default=16, help="Frames (1..48)")
    args = parser.parse_args()
    out_dir = Path(args.out_dir) if args.out_dir is not None else None
    resolved_out = resolve_output_path(args.out, out_dir=out_dir)
    render_clip(
        args.prompt,
        resolved_out,
        width=args.width,
        height=args.height,
        frames_count=args.frames,
    )


if __name__ == "__main__":
    main()
