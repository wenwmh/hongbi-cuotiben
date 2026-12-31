"""Adaptive ink-edge detection for handwritten answer-region cropping.

Prevents tight VLM bounding boxes from slicing through the top or bottom line of
handwritten fractions, radicals, superscripts, or characters (e.g. Chen Yanxin P0).
"""

from __future__ import annotations

from PIL import Image


def _strip_has_stroke_ink(gray_img: Image.Image, box: tuple[int, int, int, int]) -> bool:
    left, top, right, bottom = box
    w = right - left
    h = bottom - top
    if w < 8 or h < 2:
        return False
    strip = gray_img.crop(box)
    try:
        px = list(strip.getdata())
    finally:
        strip.close()
    total = len(px)
    if total == 0:
        return False

    # Estimate local paper background brightness via upper quartile sample.
    step = max(1, total // 256)
    sampled = sorted(px[::step])
    bg = sampled[min(len(sampled) - 1, int(len(sampled) * 0.78))]
    ink_thresh = min(195, max(90, bg - 34))

    dark_count = 0
    horiz_transitions = 0
    for row_idx in range(h):
        row_off = row_idx * w
        prev_dark = False
        for col_idx in range(w):
            is_dark = px[row_off + col_idx] < ink_thresh
            if is_dark:
                dark_count += 1
            if is_dark != prev_dark:
                horiz_transitions += 1
                prev_dark = is_dark

    # Require both ink coverage (>1.4%) and horizontal stroke transitions (>=4 per row avg)
    # so a solid horizontal printed rule line does not trigger runaway vertical expansion.
    density = dark_count / float(total)
    return density >= 0.014 and horiz_transitions >= max(6, h * 3)


def expand_crop_rect_for_edge_ink(
    page_img: Image.Image,
    rect: tuple[int, int, int, int],
    *,
    band_px: int = 5,
    step_px: int = 14,
    max_steps: int = 3,
) -> tuple[int, int, int, int]:
    left, top, right, bottom = rect
    pw, ph = page_img.width, page_img.height
    if right - left < 16 or bottom - top < 16:
        return rect

    gray = page_img.convert("L")
    try:
        for _ in range(max_steps):
            if top <= 0:
                break
            b_end = min(bottom, top + band_px)
            if not _strip_has_stroke_ink(gray, (left, top, right, b_end)):
                break
            top = max(0, top - step_px)

        for _ in range(max_steps):
            if bottom >= ph:
                break
            t_start = max(top, bottom - band_px)
            if not _strip_has_stroke_ink(gray, (left, t_start, right, bottom)):
                break
            bottom = min(ph, bottom + step_px)
    finally:
        gray.close()

    return (left, top, right, bottom)
