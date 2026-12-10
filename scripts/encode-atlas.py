#!/usr/bin/env python3
"""Turn the atlas sheets into the lossless WebP the page ships.

`reference/tools/build_sprites.py` and `scripts/normalize-outlines.py` write
and read PNG. The page fetches WebP: the same pixels, bit for bit, in about
60% of the bytes - and the atlas is the largest thing a visitor downloads.
This is the last step of a regeneration:

    python3 scripts/encode-atlas.py src/assets/sprites             # PNG -> WebP
    python3 scripts/encode-atlas.py src/assets/sprites --decode    # WebP -> PNG

Encoding reads every `sheet-*.png`, writes `sheet-*.webp` beside it, decodes
that again and compares it with the source pixel for pixel - colour under
fully transparent pixels included, which the filtering at a sprite's edge can
reach - and only then removes the PNG. `--decode` writes the PNGs back for the
tools that want them and leaves the WebP alone; encode again when done.

Needs Pillow with WebP support.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from PIL import Image


def encode(png: Path) -> None:
    source = Image.open(png).convert("RGBA")
    webp = png.with_suffix(".webp")
    # `exact` keeps the RGB of transparent pixels; `method=6` is the slowest,
    # smallest search. Lossless WebP is deterministic, so a rebuild from the
    # same PNG is the same file and the same content hash.
    source.save(webp, format="WEBP", lossless=True, quality=100, method=6, exact=True)
    with Image.open(webp) as written:
        if written.convert("RGBA").tobytes() != source.tobytes():
            webp.unlink()
            raise SystemExit(f"{webp.name}: does not decode to the pixels of {png.name}")
    before, after = png.stat().st_size, webp.stat().st_size
    png.unlink()
    print(f"{png.name} -> {webp.name}: {before} -> {after} bytes ({after / before:.0%})")


def decode(webp: Path) -> None:
    png = webp.with_suffix(".png")
    Image.open(webp).convert("RGBA").save(png, optimize=True)
    print(f"{webp.name} -> {png.name}")


def main() -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n")[0])
    parser.add_argument("directory", type=Path, help="src/assets/sprites")
    parser.add_argument("--decode", action="store_true", help="write the PNGs back instead")
    args = parser.parse_args()

    suffix = ".webp" if args.decode else ".png"
    sheets = sorted(args.directory.glob(f"sheet-*{suffix}"))
    if not sheets:
        print(f"no sheet-*{suffix} in {args.directory}", file=sys.stderr)
        return 1
    for sheet in sheets:
        (decode if args.decode else encode)(sheet)
    return 0


if __name__ == "__main__":
    sys.exit(main())
