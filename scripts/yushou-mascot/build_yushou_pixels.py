#!/usr/bin/env python3
"""
Yushou (玉守) Mascot Production Pipeline CLI
============================================

Self-contained asset pipeline for Vigil's unified「玉守」mascot system:
1. `--extract-3d`: Extract flat `#1E222A` 3D figurine masters with face-safe cavity
   protection, 1px edge color decontamination, and unified `(62, 72, 952, 962)`
   -> `512x512` RGBA PNG output (used by Settings 90pt showcase).
2. `--build-pixels`: Snap `1024x1024` Hi-Bit pixel masters cleanly onto a `64x64`
   integer grid (`crop_box=(36, 14, 988, 966)`), unify canonical 3D-faithful
   eyes/nose/mouth/cheeks (`unify_face_canonical`), and render 8-frame `work`
   (7.5 FPS) & `idle` (2.5 FPS) `512x64` horizontal RGBA sprite strips.
3. `--install-dir`: Drop generated `agent_mascot_<slug>.png` and/or
   `agent_pixel_<slug>_{work,idle}.png` directly into `macos/Resources/`.
"""

from __future__ import annotations

import argparse
import math
import shutil
import sys
from collections import deque
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Sequence, Tuple

from PIL import Image, ImageDraw

RGBA = Tuple[int, int, int, int]
RGB = Tuple[int, int, int]
T: RGBA = (0, 0, 0, 0)

DEFAULT_BG_HEX = "#1E222A"
DEFAULT_3D_CROP: Tuple[int, int, int, int] = (62, 72, 952, 962)
DEFAULT_3D_SIZE = 512
DEFAULT_PIXEL_CROP: Tuple[int, int, int, int] = (36, 14, 988, 966)
# Normalized face-safe cavity protection box on a 1024x1024 canvas
# (protects eyes, brows, cinnabar gem, nose, smile, and inner monocle/goggle lenses).
DEFAULT_FACE_SAFE_NORM: Tuple[float, float, float, float] = (0.27, 0.25, 0.73, 0.67)


def hx(s: str, a: int = 255) -> RGBA:
    s = s.strip().lstrip("#")
    if len(s) != 6:
        raise ValueError(f"Expected 6-digit hex color, got: {s!r}")
    return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16), a)


def parse_rgb_hex(s: str) -> RGB:
    r, g, b, _ = hx(s)
    return (r, g, b)


def blend_px(im: Image.Image, x: int, y: int, c: RGBA) -> None:
    if not (0 <= x < 64 and 0 <= y < 64) or c[3] == 0:
        return
    px = im.load()
    if c[3] == 255 or px[x, y][3] == 0:
        px[x, y] = c
        return
    bg = px[x, y]
    a = c[3] / 255.0
    ba = bg[3] / 255.0
    oa = a + ba * (1.0 - a)
    if oa <= 0:
        return
    r = int((c[0] * a + bg[0] * ba * (1.0 - a)) / oa)
    g = int((c[1] * a + bg[1] * ba * (1.0 - a)) / oa)
    b = int((c[2] * a + bg[2] * ba * (1.0 - a)) / oa)
    px[x, y] = (r, g, b, int(round(oa * 255)))


# ============================================================================
# Stage 1: 3D Figurine Extraction (--extract-3d)
# ============================================================================
def _color_dist(c1: RGB, c2: RGB) -> float:
    return math.sqrt((c1[0] - c2[0]) ** 2 + (c1[1] - c2[1]) ** 2 + (c1[2] - c2[2]) ** 2)


def extract_3d_master(
    src_path: Path,
    bg_rgb: RGB = (30, 34, 42),
    tolerance: int = 28,
    max_chroma: int = 22,
    clear_cavities: bool = False,
    crop_box: Tuple[int, int, int, int] = DEFAULT_3D_CROP,
    out_size: int = DEFAULT_3D_SIZE,
) -> Image.Image:
    """
    Extract a 3D figurine master from a flat `#1E222A` backdrop into a crisp
    transparent RGBA PNG with face-safe cavity protection, 1px exterior
    de-fringing, and unified `(62, 72, 952, 962)` -> `512x512` framing.
    """
    im = Image.open(src_path).convert("RGBA")
    w, h = im.size
    px = im.load()

    def is_bg_pixel(r: int, g: int, b: int) -> bool:
        chroma = max(r, g, b) - min(r, g, b)
        return (
            abs(r - bg_rgb[0]) <= tolerance
            and abs(g - bg_rgb[1]) <= tolerance
            and abs(b - bg_rgb[2]) <= tolerance
            and chroma <= max_chroma
        )

    visited = bytearray(w * h)
    bg_mask = bytearray(w * h)
    q: deque[Tuple[int, int]] = deque()

    # Seed BFS strictly from outer border edges so dark eyes/goggles/gaps stay intact
    for x in range(w):
        for y in (0, h - 1):
            idx = y * w + x
            if not visited[idx]:
                r, g, b, a = px[x, y]
                if a < 128 or is_bg_pixel(r, g, b):
                    visited[idx] = 1
                    bg_mask[idx] = 1
                    q.append((x, y))
    for y in range(h):
        for x in (0, w - 1):
            idx = y * w + x
            if not visited[idx]:
                r, g, b, a = px[x, y]
                if a < 128 or is_bg_pixel(r, g, b):
                    visited[idx] = 1
                    bg_mask[idx] = 1
                    q.append((x, y))

    while q:
        cx, cy = q.popleft()
        for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
            if 0 <= nx < w and 0 <= ny < h:
                nidx = ny * w + nx
                if not visited[nidx]:
                    visited[nidx] = 1
                    r, g, b, a = px[nx, ny]
                    if a < 128 or is_bg_pixel(r, g, b):
                        bg_mask[nidx] = 1
                        q.append((nx, ny))

    # Optional interior background-cavity clearing with strict face-safe protection
    if clear_cavities:
        fx0 = int(round(DEFAULT_FACE_SAFE_NORM[0] * w))
        fy0 = int(round(DEFAULT_FACE_SAFE_NORM[1] * h))
        fx1 = int(round(DEFAULT_FACE_SAFE_NORM[2] * w))
        fy1 = int(round(DEFAULT_FACE_SAFE_NORM[3] * h))
        strict_tol = max(12, tolerance - 8)
        for y in range(1, h - 1):
            for x in range(1, w - 1):
                idx = y * w + x
                if bg_mask[idx]:
                    continue
                if fx0 <= x <= fx1 and fy0 <= y <= fy1:
                    continue  # Face-safe cavity protection: never touch eyes/face/goggles!
                r, g, b, a = px[x, y]
                chroma = max(r, g, b) - min(r, g, b)
                if a < 128 or (
                    abs(r - bg_rgb[0]) <= strict_tol
                    and abs(g - bg_rgb[1]) <= strict_tol
                    and abs(b - bg_rgb[2]) <= strict_tol
                    and chroma <= max(14, max_chroma - 6)
                ):
                    bg_mask[idx] = 1

    # Apply transparent cutout + 1px exterior halo decontamination
    out = im.copy()
    opx = out.load()
    feather_tol = float(tolerance + 24)
    for y in range(h):
        for x in range(w):
            idx = y * w + x
            if bg_mask[idx]:
                opx[x, y] = T
                continue
            # Check if 4-neighbor is background (1px silhouette edge)
            touches_bg = False
            for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                if 0 <= nx < w and 0 <= ny < h and bg_mask[ny * w + nx]:
                    touches_bg = True
                    break
            if touches_bg:
                r, g, b, a = opx[x, y]
                dist = _color_dist((r, g, b), bg_rgb)
                if dist < feather_tol:
                    t = max(0.0, min(1.0, (dist - tolerance * 0.65) / (feather_tol - tolerance * 0.65)))
                    new_a = int(round(a * t))
                    if new_a <= 12:
                        opx[x, y] = T
                    elif t > 0.05:
                        # Un-premultiply dark #1E222A fringe from edge pixel
                        ur = max(0, min(255, int(round((r - bg_rgb[0] * (1.0 - t)) / t))))
                        ug = max(0, min(255, int(round((g - bg_rgb[1] * (1.0 - t)) / t))))
                        ub = max(0, min(255, int(round((b - bg_rgb[2] * (1.0 - t)) / t))))
                        opx[x, y] = (ur, ug, ub, new_a)

    # Scale crop_box proportionally if source is not 1024x1024
    sx = w / 1024.0
    sy = h / 1024.0
    scaled_crop = (
        int(round(crop_box[0] * sx)),
        int(round(crop_box[1] * sy)),
        int(round(crop_box[2] * sx)),
        int(round(crop_box[3] * sy)),
    )
    cropped = out.crop(scaled_crop)
    if cropped.size != (out_size, out_size):
        cropped = cropped.resize((out_size, out_size), Image.Resampling.LANCZOS)
    return cropped


# ============================================================================
# Stage 2: 1024 -> 64x64 Integer Snap & Canonical Face Unification
# ============================================================================
def snap_1024_to_64(
    src_path: Path,
    crop_box: Tuple[int, int, int, int] = DEFAULT_PIXEL_CROP,
) -> Image.Image:
    """
    Re-snap a 1024x1024 Hi-Bit pixel master onto a clean 64x64 integer grid
    using `(36, 14, 988, 966)` headroom-preserving crop and 3x3 median sampling.
    If the source is already a canonical 64x64 RGBA master, return a copy directly.
    """
    im = Image.open(src_path).convert("RGBA")
    w, h = im.size
    if (w, h) == (64, 64):
        return im.copy()
    if (w, h) != (1024, 1024):
        sx = w / 1024.0
        sy = h / 1024.0
        crop_box = (
            int(round(crop_box[0] * sx)),
            int(round(crop_box[1] * sy)),
            int(round(crop_box[2] * sx)),
            int(round(crop_box[3] * sy)),
        )
    cropped = im.crop(crop_box)
    cw, ch = cropped.size
    px = cropped.load()
    step_x = cw / 64.0
    step_y = ch / 64.0
    out = Image.new("RGBA", (64, 64), T)
    opx = out.load()
    for gy in range(64):
        for gx in range(64):
            cx = int(round((gx + 0.5) * step_x))
            cy = int(round((gy + 0.5) * step_y))
            samples: List[RGB] = []
            for dy in (-2, 0, 2):
                for dx in (-2, 0, 2):
                    sx_i = max(0, min(cw - 1, cx + dx))
                    sy_i = max(0, min(ch - 1, cy + dy))
                    r, g, b, a = px[sx_i, sy_i]
                    if a >= 128:
                        samples.append((r, g, b))
            if len(samples) >= 5:
                rs = sorted(s[0] for s in samples)
                gs = sorted(s[1] for s in samples)
                bs = sorted(s[2] for s in samples)
                mid = len(samples) // 2
                opx[gx, gy] = (rs[mid], gs[mid], bs[mid], 255)
    return out


def cool_jade_normalize_agy(im: Image.Image) -> Image.Image:
    """Cool & brighten Antigravity's belly/face whites into snow-white ice-jade matching the Bible."""
    out = im.copy()
    px = out.load()
    for y in range(18, 64):
        for x in range(14, 52):
            r, g, b, a = px[x, y]
            if a <= 200:
                continue
            # Cool warm ivory cast first
            if r > 175 and g > 170 and b > 145 and (r - b) > 9 and (r - g) < 16:
                if y >= 34 or (25 <= x <= 45 and 22 <= y <= 36):
                    nb = min(255, int(r * 1.02))
                    nr = max(0, r - 4)
                    ng = min(255, g)
                    r, g, b = nr, ng, nb
                    px[x, y] = (r, g, b, a)
            # Gently lift slightly dim snow-white belly shading (lum ~224 -> ~237)
            if y >= 42 and 18 <= x <= 46 and min(r, g, b) >= 182 and (max(r, g, b) - min(r, g, b)) <= 34:
                px[x, y] = (min(250, r + 11), min(253, g + 12), min(255, b + 12), a)
    return out


def unify_face_canonical(im: Image.Image, mid: str) -> Image.Image:
    """
    Stamp the canonical 3D-faithful「玉守」face onto a 64x64 Hi-Bit rabbit:
    - Rounded almond left eye (x=28..34, y=28..32) + outer-left milky sclera + catchlight
    - Clean 3/4-perspective right eye (x=40..44, y=28..32) + outer-right sclera
    - Soft orbital socket AA + unobstructed brow on Copilot + clean right rim on Codex
    - Unified cute pink nose, warm rose-taupe ω smile, and rosy sakura cheeks
    """
    out = im.copy()
    px = out.load()

    def is_gold(c: RGBA) -> bool:
        return False

    def is_agy_hood(x: int, y: int) -> bool:
        return mid == "01_antigravity" and (x >= 44 or (x == 43 and y <= 28) or (x <= 27 and y <= 31))

    def safe_set(x: int, y: int, col: RGBA, only_opaque: bool = True) -> None:
        if not (0 <= x < 64 and 0 <= y < 64):
            return
        cur = px[x, y]
        if only_opaque and cur[3] < 200:
            return
        if is_gold(cur) or is_agy_hood(x, y):
            return
        px[x, y] = col

    skin = hx("#F3F7FD")
    skin_shade = hx("#E4EDF7")

    if mid == "07_copilot":
        for x in range(28, 34):
            safe_set(x, 27, skin_shade)
        safe_set(27, 28, skin)
        safe_set(26, 29, hx("#B0BCCF"))
        safe_set(26, 30, skin_shade)
        px[46, 34] = T
        safe_set(38, 34, skin)
    elif mid == "03_codex":
        for y in range(28, 32):
            safe_set(44, y, skin)
            if px[45, y][3] > 200 and px[45, y][0] < 90:
                px[45, y] = hx("#D6E0EE")

    for (x0, y0, x1, y1) in [(27, 27, 34, 33), (40, 27, 44, 33)]:
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                if mid == "07_copilot" and y == 27 and x >= 41:
                    continue
                if mid == "01_antigravity" and (y == 27 or x >= 44):
                    continue
                if mid == "05_workbuddy" and x == 27 and px[x, y][1] > px[x, y][0] + 15:
                    continue
                if x == 44 and px[45, y][3] < 128 and px[x, y][0] < 120:
                    continue
                safe_set(x, y, skin)
    for y in (32, 33):
        safe_set(43, y, skin)
        if px[44, y][3] > 200 and px[44, y][0] > 240 and px[44, y][1] > 240:
            safe_set(44, y, skin)

    left_eye: List[Tuple[int, int, RGBA]] = [
        (28, 28, hx("#DCE5F0")), (29, 28, hx("#CFD9E8")),
        (30, 28, hx("#1E222E")), (31, 28, hx("#1E222E")), (32, 28, hx("#1E222E")),
        (33, 28, hx("#CFDDE2")), (34, 28, hx("#E6EEF7")),
        (27, 29, hx("#CBC3C8")), (28, 29, hx("#B6B1BC")),
        (29, 29, hx("#232734")), (30, 29, hx("#1D212D")), (31, 29, hx("#1D212D")),
        (32, 29, hx("#FFFFFF")), (33, 29, hx("#1E222E")), (34, 29, hx("#E2EBF4")),
        (28, 30, hx("#DCE7F5")), (29, 30, hx("#FFFFFF")),
        (30, 30, hx("#1E222E")), (31, 30, hx("#1D212D")), (32, 30, hx("#1D212D")), (33, 30, hx("#1E222E")),
        (34, 30, hx("#D4E1E6")),
        (28, 31, hx("#EEF5FD")), (29, 31, hx("#FFFFFF")),
        (30, 31, hx("#4A3E5E")), (31, 31, hx("#1D212D")), (32, 31, hx("#1D212D")), (33, 31, hx("#1E222E")),
        (34, 31, hx("#DCE5EE")),
        (29, 32, hx("#F5F9FE")),
        (30, 32, hx("#2B2C3D")), (31, 32, hx("#534869")), (32, 32, hx("#514666")), (33, 32, hx("#282A3A")),
    ]
    for x, y, col in left_eye:
        safe_set(x, y, col)

    right_eye: List[Tuple[int, int, RGBA]] = [
        (40, 28, hx("#E3EBF5")), (41, 28, hx("#1E222E")), (42, 28, hx("#1E222E")), (43, 28, hx("#CFD8E6")),
        (40, 29, hx("#E6EEF7")), (41, 29, hx("#FFFFFF")), (42, 29, hx("#1D212D")), (43, 29, hx("#1E222E")),
        (41, 30, hx("#1D212D")), (42, 30, hx("#1D212D")), (43, 30, hx("#FFFFFF")),
        (41, 31, hx("#1E222E")), (42, 31, hx("#4E4262")), (43, 31, hx("#FFFFFF")),
        (41, 32, hx("#C8D0DF")), (42, 32, hx("#6F6382")), (43, 32, skin),
    ]
    for x, y, col in right_eye:
        safe_set(x, y, col)

    for y in range(33, 38):
        for x in range(34, 43):
            if mid == "03_codex" and y <= 34 and is_gold(px[x, y]):
                continue
            cur = px[x, y]
            if cur[3] > 200 and not (cur[0] > 235 and cur[1] < 205 and cur[2] < 205):
                safe_set(x, y, skin)

    safe_set(38, 33, hx("#E8B0AF"))
    safe_set(39, 33, hx("#F5C4C0"))
    safe_set(39, 34, hx("#C48B8A"))

    smile_pts: List[Tuple[int, int, RGBA]] = [
        (39, 35, hx("#BE9B93")), (41, 35, hx("#CBB3A7")),
        (35, 36, hx("#AF8A85")), (36, 36, hx("#C9ACA1")),
        (37, 36, hx("#CBB0A5")), (38, 36, hx("#B08E89")),
        (39, 36, hx("#D8C4BF")), (40, 36, hx("#B08D87")),
    ]
    for x, y, col in smile_pts:
        safe_set(x, y, col)

    blush_strong = hx("#F7BCBA")
    blush_soft = hx("#F9CDC9")
    left_cheek = [
        (29, 33, blush_soft), (30, 33, blush_soft),
        (28, 34, blush_strong), (29, 34, blush_strong), (30, 34, blush_strong), (31, 34, blush_soft),
        (28, 35, blush_strong), (29, 35, blush_strong), (30, 35, blush_strong), (31, 35, blush_soft),
        (29, 36, blush_soft), (30, 36, blush_soft),
    ]
    right_cheek = [
        (43, 33, blush_soft), (44, 33, blush_strong),
        (43, 34, blush_soft), (44, 34, blush_strong),
        (44, 35, blush_soft),
    ]
    for x, y, col in left_cheek + right_cheek:
        if 0 <= x < 64 and 0 <= y < 64 and px[x, y][3] > 200:
            r, g, b, _ = px[x, y]
            if r > 175 and g > 160 and b > 155 and not is_gold(px[x, y]):
                safe_set(x, y, col)

    return out


# ============================================================================
# Stage 2.5: Official 3D Design Bible Signature-Mark & Silhouette Refinements
# ============================================================================
def _paint_canonical_ruby(
    im: Image.Image,
    x0: int = 35,
    y0: int = 22,
    compact_badge: bool = False,
) -> None:
    """Stamp the canonical cinnabar cabochon「守心印」(#D4483B / #F26B4E / #8E1F1B)."""
    px = im.load()
    c_rim = hx("#8E1F1B")
    c_mid = hx("#D4483B")
    c_glow = hx("#F26B4E")
    c_hi = hx("#FFD8CE")
    c_spec = hx("#FFFFFF")
    if compact_badge:
        # Crisp 4x3 cabochon badge for Slot-H hats/helmets (Antigravity / Copilot)
        pts = [
            (0, 0, c_mid), (1, 0, c_spec), (2, 0, c_glow), (3, 0, c_mid),
            (0, 1, c_mid), (1, 1, c_glow), (2, 1, c_mid), (3, 1, c_rim),
            (1, 2, c_rim), (2, 2, c_rim),
        ]
    else:
        # Canonical 4x4 upright oval cabochon (x=35..38, y=22..25)
        pts = [
            (1, 0, c_mid), (2, 0, c_mid),
            (0, 1, c_mid), (1, 1, c_spec), (2, 1, c_glow), (3, 1, c_mid),
            (0, 2, c_mid), (1, 2, c_hi), (2, 2, c_mid), (3, 2, c_rim),
            (1, 3, c_rim), (2, 3, c_rim),
        ]
    for dx, dy, col in pts:
        x, y = x0 + dx, y0 + dy
        if 0 <= x < 64 and 0 <= y < 64:
            px[x, y] = col


def _paint_titanium_collar(im: Image.Image) -> None:
    """
    Paint the official Bible Signature Mark B「灵犀环」:
    - Delicate 1px brushed Grade-5 titanium wire curving across head-body crease (y=40..43)
    - Left-shoulder CNC circular micro-clasp at (21, 41) (#C8D5E6 rim + #3B4352 dark core)
    """
    px = im.load()
    ti_dark = hx("#7A879C")
    ti_mid = hx("#9AA5B4")
    ti_hi = hx("#C9D6E6")
    ti_core = hx("#3B4352")

    # Shallow cloud-shoulder collar arc across chest (only on opaque body pixels)
    arc: List[Tuple[int, int, RGBA]] = [
        (19, 40, ti_dark), (20, 40, ti_mid),
        (23, 41, ti_mid), (24, 41, ti_hi), (25, 42, ti_mid), (26, 42, ti_mid),
        (27, 42, ti_hi), (28, 42, ti_mid), (29, 43, ti_mid), (30, 43, ti_mid),
        (31, 43, ti_hi), (32, 43, ti_hi), (33, 43, ti_hi), (34, 43, ti_mid),
        (35, 43, ti_mid), (36, 43, ti_hi), (37, 43, ti_hi), (38, 43, ti_mid),
        (39, 42, ti_mid), (40, 42, ti_hi), (41, 42, ti_mid), (42, 42, ti_mid),
        (43, 41, ti_mid), (44, 41, ti_dark), (45, 40, ti_dark),
    ]
    for x, y, col in arc:
        if 0 <= x < 64 and 0 <= y < 64 and px[x, y][3] >= 200:
            px[x, y] = col
            # 1px soft porcelain under-shadow directly beneath the thin wire
            if y + 1 < 64 and px[x, y + 1][3] >= 200:
                r, g, b, a = px[x, y + 1]
                if min(r, g, b) > 205:
                    px[x, y + 1] = (max(0, r - 18), max(0, g - 15), max(0, b - 10), a)

    # Left-shoulder CNC circular micro-clasp (3x3 centered at 21, 41)
    clasp = [
        (20, 40, ti_hi), (21, 40, ti_hi), (22, 40, ti_mid),
        (20, 41, ti_mid), (21, 41, ti_core), (22, 41, ti_hi),
        (20, 42, ti_dark), (21, 42, ti_mid), (22, 42, ti_dark),
    ]
    for x, y, col in clasp:
        if 0 <= x < 64 and 0 <= y < 64 and px[x, y][3] >= 200:
            px[x, y] = col


def _paint_codex_monocle(im: Image.Image) -> None:
    """Stamp a razor-clean 1px hexagonal champagne-gold monocle framing left eye (never overlapping pupil/sclera)."""
    px = im.load()
    g_hi = hx("#FFF2B8")
    g_mid = hx("#DFB858")
    g_dark = hx("#A8812E")
    rim: List[Tuple[int, int, RGBA]] = [
        # Top edge (y=27)
        (29, 27, g_hi), (30, 27, g_hi), (31, 27, g_mid), (32, 27, g_mid), (33, 27, g_mid),
        # Left edge (x=27..28)
        (28, 28, g_hi), (27, 29, g_mid), (27, 30, g_mid), (27, 31, g_dark), (28, 32, g_dark),
        # Right edge (x=34..35)
        (34, 28, g_mid), (35, 29, g_hi), (35, 30, g_mid), (35, 31, g_mid), (34, 32, g_dark),
        # Bottom edge (y=33)
        (29, 33, g_dark), (30, 33, g_mid), (31, 33, g_mid), (32, 33, g_mid), (33, 33, g_dark),
        # Sleek 1px horizontal temple arm leftward to rear halo (y=30)
        (26, 30, g_mid), (25, 30, g_hi), (24, 30, g_mid), (23, 30, g_dark), (22, 30, g_dark),
    ]
    for x, y, col in rim:
        if 0 <= x < 64 and 0 <= y < 64 and px[x, y][3] >= 200:
            px[x, y] = col


def refine_master_bible_fidelity(
    im: Image.Image,
    mid: str,
    base_master: Optional[Image.Image] = None,
) -> Image.Image:
    """
    Apply deterministic Official 3D Design Bible fidelity refinements per agent:
    - Base: restore titanium collar「灵犀环」+ shoulder CNC micro-clasp, balance left rim
    - Antigravity: crisp hat-badge ruby with subtle contrast rim
    - Claude: canonical ruby saturation & soft paw-to-lantern edge
    - Codex: clean ear/halo noise, restore titanium collar (from base belly), crisp gold monocle
    - Pi: vibrant canonical cinnabar ruby
    - WorkBuddy: crisp canonical cinnabar ruby
    - DeepSeek (DSH): remove only stray spout without flat-cutting whale dome or nicks; round crown
    - Copilot: restore missing helmet-brow cinnabar ruby badge, trim hip nub, prep clean white scarf join
    """
    out = im.copy()
    px = out.load()

    if mid == "00_base":
        _paint_titanium_collar(out)
        # Soften overly dark left belly rim pixels toward cool porcelain
        for y in range(43, 55):
            r, g, b, a = px[16, y]
            if a >= 200 and max(r, g, b) < 160:
                px[16, y] = (min(210, r + 34), min(220, g + 34), min(232, b + 36), a)

    elif mid == "01_antigravity":
        # Crisp hat-badge ruby centered on rainbow beanie front (x=34..37, y=18..20)
        _paint_canonical_ruby(out, x0=34, y0=18, compact_badge=True)

    elif mid == "02_claude":
        _paint_canonical_ruby(out, x0=35, y0=22, compact_badge=False)
        # Soften jagged dark pixels along right paw edge before lantern slice
        for y in range(42, 47):
            r, g, b, a = px[46, y]
            if a >= 200 and max(r, g, b) < 150:
                px[46, y] = hx("#D6E2F0")

    elif mid == "03_codex":
        # 1. Remove muddy dark-gold halo noise floating between ears (x=30..34, y=12..17)
        for y in range(11, 19):
            for x in range(29, 36):
                r, g, b, a = px[x, y]
                if a >= 180 and max(r, g, b) < 195:
                    px[x, y] = T
        # 2. Trim bulky noisy dark clump stuck to outer right ear (x=48..52, y=17..27) into sleek 2px arc
        for y in range(17, 28):
            for x in range(47, 53):
                r, g, b, a = px[x, y]
                if a >= 180 and max(r, g, b) < 175:
                    px[x, y] = T
        # Repaint sleek 2px dark-slate & champagne-gold rear halo tail curving behind right ear
        for (hx_p, hy_p, col) in [
            (47, 19, hx("#363E50")), (48, 20, hx("#D4B054")), (48, 21, hx("#2A303E")),
            (49, 22, hx("#363E50")), (49, 23, hx("#D4B054")), (48, 24, hx("#2A303E")),
            (48, 25, hx("#363E50")), (47, 26, hx("#A88635")),
        ]:
            if px[hx_p, hy_p][3] < 200:
                px[hx_p, hy_p] = col
        # 3. Clean old broken gold/brown fragments around left eye & cheek before painting clean monocle
        skin = hx("#F3F7FD")
        for y in range(26, 35):
            for x in range(22, 36):
                r, g, b, a = px[x, y]
                if a >= 200 and r > 135 and g > 100 and b < 135 and (r - b) > 25:
                    # Preserve cheek blush (x=28..31, y=34..35)
                    if 28 <= x <= 31 and y >= 33:
                        continue
                    px[x, y] = skin
        # Re-stamp crisp canonical eyes/cheeks so zero gold leftovers contaminate left eye
        out = unify_face_canonical(out, mid)
        px = out.load()
        _paint_codex_monocle(out)
        # 4. Replace muddy brown-gold chest chain & 3x3 black chest lump (y=39..46) with clean belly + titanium collar
        if base_master is not None:
            bpx = base_master.load()
            for y in range(38, 47):
                for x in range(19, 46):
                    if bpx[x, y][3] >= 200 and px[x, y][3] >= 200:
                        px[x, y] = bpx[x, y]
        else:
            for y in range(39, 47):
                for x in range(20, 45):
                    r, g, b, a = px[x, y]
                    if a >= 200 and (max(r, g, b) < 185 or (r - b) > 18):
                        px[x, y] = hx("#EEF4FB") if y < 44 else hx("#E2ECF7")
            _paint_titanium_collar(out)
        _paint_canonical_ruby(out, x0=35, y0=22, compact_badge=False)

    elif mid == "04_pi":
        _paint_canonical_ruby(out, x0=35, y0=22, compact_badge=False)

    elif mid == "05_workbuddy":
        _paint_canonical_ruby(out, x0=35, y0=22, compact_badge=False)

    elif mid == "06_dsh":
        # Remove ONLY the stray static water spout pixels strictly between ears (x=32..38, y=4..14)
        for y in range(4, 15):
            for x in range(32, 39):
                px[x, y] = T
        # Paint smooth rounded sapphire-blue whale crown dome at y=14 (eliminating flat horizontal cut!)
        dome: List[Tuple[int, int, RGBA]] = [
            (31, 15, hx("#2A69C8")), (38, 15, hx("#2A69C8")),
            (32, 14, hx("#367AE0")), (33, 14, hx("#4E96F8")),
            (34, 14, hx("#69B4FF")), (35, 14, hx("#9EE8FF")),  # blowhole highlight
            (36, 14, hx("#5EA6FF")), (37, 14, hx("#3B80E6")),
            (34, 13, hx("#5AA4FA")), (35, 13, hx("#78C4FF")), (36, 13, hx("#4F94F4")),
        ]
        for x, y, col in dome:
            px[x, y] = col
        _paint_canonical_ruby(out, x0=35, y0=22, compact_badge=False)

    elif mid == "07_copilot":
        # 1. Restore missing Signature Mark A: jewel-like cinnabar ruby badge on helmet brow (x=35..38, y=19..21)
        for x in range(34, 40):
            if px[x, 18][3] >= 180:
                px[x, 18] = hx("#232836")
        _paint_canonical_ruby(out, x0=35, y0=19, compact_badge=True)
        # 2. Clean raw static scarf tail at left (x=6..19, y=31..46) without carving into left shoulder/hip!
        for y in range(31, 47):
            for x in range(6, 20):
                px[x, y] = T
        # Restore smooth pear-egg left-hip contour (x=16..20, y=42..55) directly from base_master so zero notch/bump exists
        if base_master is not None:
            bpx = base_master.load()
            for y in range(42, 56):
                for x in range(16, 21):
                    if bpx[x, y][3] >= 200 and px[x, y][3] < 200:
                        px[x, y] = bpx[x, y]
        # Clean the neck band pixels (y=38..44) from patchy dark zebra stripes into crisp white aviator silk
        for y in range(38, 45):
            for x in range(20, 45):
                r, g, b, a = px[x, y]
                if a >= 200 and max(r, g, b) < 110 and y <= 43:
                    px[x, y] = hx("#DCE6F2") if y < 42 else hx("#69768C")

    return out


# ============================================================================
# Stage 3: Shared Pixel Animation Primitives & Agent Choreographies
# ============================================================================
def shift_sprite(im: Image.Image, dx: int = 0, dy: int = 0) -> Image.Image:
    if dx == 0 and dy == 0:
        return im.copy()
    out = Image.new("RGBA", (64, 64), T)
    out.paste(im, (dx, dy))
    return out


def breathe_squash(im: Image.Image, amount: int = 1, anchor_y: int = 53) -> Image.Image:
    """Seated breathing: keep y >= anchor_y planted and compress upper torso down by `amount` px."""
    if amount <= 0:
        return im.copy()
    out = Image.new("RGBA", (64, 64), T)
    px = im.load()
    opx = out.load()
    for y in range(anchor_y, 64):
        for x in range(64):
            opx[x, y] = px[x, y]
    for y in range(anchor_y - 1, -1, -1):
        ny = y + amount
        if ny < 64:
            for x in range(64):
                if px[x, y][3] > 0:
                    opx[x, ny] = px[x, y]
    return out


def wiggle_ears(im: Image.Image, left_dx: int = 0, right_dx: int = 0, split_y: int = 14) -> Image.Image:
    """Gently shift upper ear tips (y < split_y) horizontally by ±1px without shearing ear clips/headphones."""
    if left_dx == 0 and right_dx == 0:
        return im.copy()
    out = im.copy()
    px = im.load()
    opx = out.load()
    for y in range(0, split_y):
        for x in range(12, 52):
            if px[x, y][3] > 0:
                if x < 33 and left_dx != 0:
                    opx[x, y] = T
                elif x >= 37 and right_dx != 0:
                    opx[x, y] = T
    for y in range(0, split_y):
        for x in range(12, 52):
            if px[x, y][3] > 0:
                if x < 33 and left_dx != 0:
                    nx = x + left_dx
                    if 0 <= nx < 64:
                        opx[nx, y] = px[x, y]
                elif x >= 37 and right_dx != 0:
                    nx = x + right_dx
                    if 0 <= nx < 64:
                        opx[nx, y] = px[x, y]
    return out


def apply_eye_expression(
    im: Image.Image,
    mode: str = "blink",
    dy_offset: int = 0,
    dx_offset: int = 0,
    preserve_gold: bool = False,
) -> Image.Image:
    """Paint curved smiling blink (`blink`) or joyful `^ ^` eyes (`happy`) over the eye boxes."""
    out = im.copy()
    px = out.load()
    l_box = (27 + dx_offset, 27 + dy_offset, 34 + dx_offset, 34 + dy_offset)
    r_box = (40 + dx_offset, 27 + dy_offset, 45 + dx_offset, 34 + dy_offset)

    skin = hx("#F3F7FD")
    for (x0, y0, x1, y1) in (l_box, r_box):
        for y in range(max(0, y0), min(64, y1 + 1)):
            for x in range(max(0, x0), min(64, x1 + 1)):
                r, g, b, a = px[x, y]
                if a < 200:
                    continue
                if preserve_gold and r > 155 and g > 125 and b < 120:
                    continue
                if r < 145 and g < 135 and b < 150:
                    px[x, y] = skin

    line_dark = hx("#2C1E22")
    line_soft = hx("#69494E")
    ly = 30 + dy_offset
    lx = 29 + dx_offset
    rx = 41 + dx_offset

    if mode == "blink":
        for (bx, w) in ((lx, 4), (rx, 3)):
            pts = (
                [(bx, ly), (bx + 1, ly + 1), (bx + 2, ly + 1), (bx + 3, ly)]
                if w == 4
                else [(bx, ly + 1), (bx + 1, ly + 1), (bx + 2, ly)]
            )
            for idx, (ex, ey) in enumerate(pts):
                if 0 <= ex < 64 and 0 <= ey < 64:
                    if preserve_gold and px[ex, ey][0] > 155 and px[ex, ey][2] < 120:
                        continue
                    px[ex, ey] = line_dark if idx in (1, 2) else line_soft
    elif mode == "happy":
        for (bx, w) in ((lx, 4), (rx, 3)):
            pts = (
                [(bx, ly + 1), (bx + 1, ly), (bx + 2, ly), (bx + 3, ly + 1)]
                if w == 4
                else [(bx, ly + 1), (bx + 1, ly), (bx + 2, ly + 1)]
            )
            for idx, (ex, ey) in enumerate(pts):
                if 0 <= ex < 64 and 0 <= ey < 64:
                    if preserve_gold and px[ex, ey][0] > 155 and px[ex, ey][2] < 120:
                        continue
                    px[ex, ey] = line_dark if idx in (1, 2) else line_soft
    return out


def draw_shadow(
    im: Image.Image,
    width: int = 16,
    y: int = 61,
    color: RGBA = hx("#1A2333", 68),
    airborne: bool = False,
) -> None:
    """
    Ultra-subtle 1px grounding contact rim tightly seated at y=61 (zero air-gap bar on dark #0B0C10 notch).
    During airborne levitation, render only a soft tapered center glow (never a flat bright horizontal dash).
    """
    x0 = 32 - width // 2
    if airborne:
        cx = 31.5
        half = max(1.0, width / 2.0)
        for x in range(x0, x0 + width):
            t = 1.0 - abs(x - cx) / (half + 0.5)
            al = int(round(color[3] * max(0.0, t)))
            if al >= 10:
                blend_px(im, x, y, (color[0], color[1], color[2], al))
        return
    for x in range(x0, x0 + width):
        edge_fade = 0.55 if (x == x0 or x == x0 + width - 1) else 1.0
        al = int(round(color[3] * edge_fade))
        blend_px(im, x, y, (color[0], color[1], color[2], al))


def _pulse_ruby_inner_glow(im: Image.Image, dy: int = 0, strong: bool = False) -> None:
    """Warm inner-core glow on the forehead cinnabar cabochon (keeps #D4483B outer silhouette intact, never bleaches)."""
    px = im.load()
    core_col = hx("#FF886B") if strong else hx("#F26B4E")
    hi_col = hx("#FFF0E8") if strong else hx("#FFD8CE")
    for (x, y, col) in [(36, 23 + dy, hi_col), (37, 23 + dy, core_col), (36, 24 + dy, core_col)]:
        if 0 <= x < 64 and 0 <= y < 64 and px[x, y][3] >= 200:
            px[x, y] = col


def draw_star4(im: Image.Image, cx: int, cy: int, size: int, core: RGBA, glow: RGBA) -> None:
    """Crisp 4-point pixel sparkle star."""
    blend_px(im, cx, cy, core)
    if size >= 1:
        for ox, oy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            blend_px(im, cx + ox, cy + oy, core if size >= 2 else glow)
    if size >= 2:
        for ox, oy in ((-2, 0), (2, 0), (0, -2), (0, 2)):
            blend_px(im, cx + ox, cy + oy, glow)
    if size >= 3:
        for ox, oy in ((-3, 0), (3, 0), (0, -3), (0, 3)):
            blend_px(im, cx + ox, cy + oy, (glow[0], glow[1], glow[2], 160))


def anim_base(master: Image.Image, frame: int, working: bool, base_master: Optional[Image.Image] = None) -> Image.Image:
    if working:
        sq = [0, 0, 1, 1, 0, 0, 0, 0][frame]
        l_ear = [0, -1, 0, 0, 0, 0, 0, 0][frame]
        r_ear = [0, 0, 0, 0, 1, 1, 0, 0][frame]
        im = wiggle_ears(breathe_squash(master, sq), l_ear, r_ear, split_y=14)
        if frame == 6:
            im = apply_eye_expression(im, "blink", dy_offset=sq)
        # Warm inner cinnabar glow on ruby (never bleaches ruby center!)
        if frame in (2, 3, 4):
            _pulse_ruby_inner_glow(im, dy=sq, strong=(frame == 3))
        # Crisp jade-gold guardian sparkles floating cleanly outside head silhouette
        if frame in (1, 2):
            draw_star4(im, 16, 17 + sq, 1 if frame == 1 else 2, hx("#FFFFFF"), hx("#FF9A8B", 200))
        elif frame in (4, 5):
            draw_star4(im, 48, 17 + sq, 2 if frame == 4 else 1, hx("#FFFFFF"), hx("#B8D8FF", 200))
    else:
        sq = 1 if frame in (3, 4) else 0
        r_ear = 1 if frame == 6 else 0
        im = wiggle_ears(breathe_squash(master, sq), 0, r_ear, split_y=14)
        if frame in (1, 2):
            _pulse_ruby_inner_glow(im, dy=sq, strong=False)
        if frame == 5:
            im = apply_eye_expression(im, "blink", dy_offset=sq)
    draw_shadow(im, 16, 61)
    return im


def anim_antigravity(master: Image.Image, frame: int, working: bool, base_master: Optional[Image.Image] = None) -> Image.Image:
    if working:
        lift = [0, -1, -2, -3, -3, -2, -1, 0][frame]
        sq = 1 if frame == 6 else 0
        shimmer_pos = [22, 25, 28, 31, 34, 37, 40, -99][frame]
        star_sz = [1, 2, 2, 3, 2, 2, 1, 1][frame]
        sh_w = [16, 14, 12, 10, 10, 12, 14, 16][frame]

        base = breathe_squash(master, sq) if sq else master.copy()
        im = shift_sprite(base, 0, lift)

        # Constrain rainbow shimmer strictly to colorful knit beanie pixels (never bleed onto left ear cuff x<=22)
        if shimmer_pos > 0:
            px = im.load()
            for y in range(max(0, 17 + lift), min(64, 29 + lift)):
                for x in range(23, 46):
                    r, g, b, a = px[x, y]
                    if a < 200:
                        continue
                    sat = max(r, g, b) - min(r, g, b)
                    if sat > 45 and abs((x + (y - (17 + lift)) // 2) - shimmer_pos) <= 1:
                        px[x, y] = (
                            min(255, int(r * 0.60 + 255 * 0.40)),
                            min(255, int(g * 0.60 + 255 * 0.40)),
                            min(255, int(b * 0.60 + 255 * 0.40)),
                            255,
                        )

        # Calm joyful ^ ^ eyes during peak levitation (no rapid W6 blink flicker!)
        if frame in (2, 3, 4):
            im = apply_eye_expression(im, "happy", dy_offset=lift)

        draw_star4(im, 16, 15 + lift, star_sz, hx("#FFFFFF"), hx("#68B5FF"))
        if frame in (2, 3, 4):
            draw_star4(im, 50, 12 + lift, 1, hx("#FFFFFF"), hx("#B394FF"))
        if lift < 0:
            draw_shadow(im, sh_w, 61, hx("#5A9BFF", 58), airborne=True)
        else:
            draw_shadow(im, 16, 61)
        return im

    sq = 1 if frame in (3, 4) else 0
    im = breathe_squash(master, sq)
    if frame == 5:
        im = apply_eye_expression(im, "blink", dy_offset=sq)
    if frame in (1, 2):
        draw_star4(im, 16, 15 + sq, 1, hx("#FFFFFF"), hx("#68B5FF"))
    elif frame == 6:
        draw_star4(im, 49, 13 + sq, 1, hx("#FFFFFF"), hx("#B394FF", 190))
    draw_shadow(im, 16, 61)
    return im


def anim_claude(master: Image.Image, frame: int, working: bool, base_master: Optional[Image.Image] = None) -> Image.Image:
    bunny_only = master.copy()
    lantern = Image.new("RGBA", (64, 64), T)
    bpx, lpx = bunny_only.load(), lantern.load()
    for y in range(28, 55):
        for x in range(47, 63):
            if bpx[x, y][3] > 0:
                # Preserve white right paw contour (x=47, y=43..46) on bunny body so swinging never cuts paw
                if x == 47 and 43 <= y <= 46 and min(bpx[x, y][:3]) > 185:
                    continue
                lpx[x, y] = bpx[x, y]
                bpx[x, y] = T

    if working:
        sq = [0, 0, 1, 1, 0, 0, 1, 0][frame]
        swing_x = [0, 1, 1, 0, 0, -1, 0, 0][frame]
        swing_y = [0, 0, 1, 0, 0, 1, 0, 0][frame]
        glow_lvl = [1, 2, 3, 2, 1, 2, 3, 2][frame]

        im = breathe_squash(bunny_only, sq)
        if frame == 7:
            im = apply_eye_expression(im, "blink", dy_offset=sq)

        cx, cy = 52 + swing_x, 42 + swing_y
        aura_r = 7 if glow_lvl >= 3 else 5
        for ay in range(cy - aura_r, cy + aura_r + 1):
            for ax in range(cx - aura_r, cx + aura_r + 1):
                d = math.hypot(ax - cx, ay - cy)
                if d <= aura_r:
                    alpha = int((1.0 - d / (aura_r + 0.5)) * (90 if glow_lvl >= 3 else 56))
                    blend_px(im, ax, ay, hx("#FFB84D", alpha))

        swung = shift_sprite(lantern, swing_x, swing_y)
        spx = swung.load()
        if glow_lvl >= 2:
            for y in range(34 + swing_y, 49 + swing_y):
                for x in range(48 + swing_x, 58 + swing_x):
                    if 0 <= x < 64 and 0 <= y < 64:
                        r, g, b, a = spx[x, y]
                        if a > 200 and r > 180 and g > 110:
                            boost = 34 if glow_lvl >= 3 else 18
                            spx[x, y] = (min(255, r + boost), min(255, g + boost), min(255, b + boost // 2), 255)
        im.alpha_composite(swung)

        # Dynamic connected brass-terracotta lantern handle arc bridging right paw/capelet seamlessly across all swing phases
        hy_base = 36 + sq
        hy_tip = 36 + swing_y
        blend_px(im, 46, hy_base, hx("#D48A5E"))
        blend_px(im, 47, hy_base, hx("#E5A474"))
        blend_px(im, 47, hy_base + 1, hx("#B86B43"))
        if swing_x > 0:
            blend_px(im, 48, hy_tip, hx("#E5A474"))
            blend_px(im, 48, hy_tip + 1, hx("#B86B43"))
            # Warm bounce fill on lower paw-to-lantern contact so zero hollow gap opens
            blend_px(im, 47, 43 + sq, hx("#E8EFF8"))
            blend_px(im, 47, 44 + sq, hx("#D8C2B0"))

        if glow_lvl >= 2:
            for (gx, gy, al) in [(44, 34 + sq, 70), (45, 35 + sq, 90), (46, 44, 65), (45, 46, 50)]:
                blend_px(im, gx, gy, hx("#FFC46B", al))

        e1_y = [32, 29, 26, 23, 20, 17, -1, -1][frame]
        e1_x = [52, 53, 54, 53, 52, 53, -1, -1][frame]
        if e1_y > 0:
            blend_px(im, e1_x, e1_y, hx("#FFF8CC", 240 if frame < 4 else 140))
            if frame in (1, 2):
                blend_px(im, e1_x, e1_y + 1, hx("#FFB84D", 140))

        e2_y = [-1, -1, -1, 31, 28, 25, 22, 19][frame]
        e2_x = [-1, -1, -1, 51, 50, 51, 52, 51][frame]
        if e2_y > 0:
            blend_px(im, e2_x, e2_y, hx("#FFE082", 210 if frame < 6 else 120))
    else:
        sq = 1 if frame in (3, 4) else 0
        im = breathe_squash(master, sq)
        if frame == 5:
            im = apply_eye_expression(im, "blink", dy_offset=sq)
        if frame in (2, 3, 4):
            for ay in range(38, 46):
                for ax in range(49, 56):
                    blend_px(im, ax, ay, hx("#FFBA52", 32))
        if frame == 6:
            blend_px(im, 52, 30, hx("#FFF2B8", 190))
    draw_shadow(im, 16, 61)
    return im


# Strictly outer-perimeter orbital track around Codex's rear halo (zero face/eye overlap!)
CODEX_ORBIT_PTS: List[Tuple[int, int]] = [
    (17, 15), (14, 19), (12, 24), (13, 30),
    (15, 35), (14, 29), (13, 23), (15, 18),
    (19, 13), (24, 11), (42, 12), (47, 17),
    (50, 22), (49, 27), (47, 21), (44, 15),
]


def anim_codex(master: Image.Image, frame: int, working: bool, base_master: Optional[Image.Image] = None) -> Image.Image:
    if working:
        sq = 1 if frame in (3, 4) else 0
        im = breathe_squash(master, sq)
        if frame == 7:
            im = apply_eye_expression(im, "blink", dy_offset=sq, preserve_gold=True)

        # Race gold orbital star strictly along outer perimeter (never overlapping face/eyes!)
        n = len(CODEX_ORBIT_PTS)
        idx = (frame * 2) % n
        for step_back, col, sz in [
            (2, hx("#C9A044", 150), 0),
            (1, hx("#F3D27A", 220), 1),
            (0, hx("#FFFBE0", 255), 2),
        ]:
            ox, oy = CODEX_ORBIT_PTS[(idx - step_back) % n]
            oy += sq
            if ox <= 19 or ox >= 46 or oy <= 12:
                if sz == 2:
                    draw_star4(im, ox, oy, 2, hx("#FFFFFF"), hx("#F5D47A"))
                elif sz == 1:
                    blend_px(im, ox, oy, col)
                    blend_px(im, ox + 1, oy, col)
                else:
                    blend_px(im, ox, oy, col)

        # Crisp champagne-gold sheen gliding ONLY along the monocle outer rim (never white-washing sclera/pupil!)
        rim_glints = {
            2: [(28, 28), (29, 27), (30, 27)],
            3: [(31, 27), (32, 27), (33, 27), (34, 28)],
            4: [(35, 29), (35, 30), (35, 31)],
            5: [(34, 32), (33, 33), (32, 33)],
        }
        for (gx, gy) in rim_glints.get(frame, []):
            blend_px(im, gx, gy + sq, hx("#FFFDF0", 230))
    else:
        sq = 1 if frame in (3, 4) else 0
        im = breathe_squash(master, sq)
        if frame == 5:
            im = apply_eye_expression(im, "blink", dy_offset=sq, preserve_gold=True)
        if frame in (1, 2):
            draw_star4(im, 13, 21 + sq, 1, hx("#FFF8D4"), hx("#E8C46E"))
        elif frame == 6:
            blend_px(im, 35, 29 + sq, hx("#FFFDF0", 220))
            blend_px(im, 34, 28 + sq, hx("#FFF2B8", 170))
    draw_shadow(im, 16, 61)
    return im


def _extract_pi_cube_and_belly(
    master: Image.Image,
    base_master: Optional[Image.Image] = None,
) -> Tuple[Image.Image, Image.Image]:
    belly = master.copy()
    cube = Image.new("RGBA", (64, 64), T)
    bpx, cpx = belly.load(), cube.load()
    base_px = base_master.load() if base_master is not None else None
    for y in range(38, 56):
        for x in range(31, 47):
            r, g, b, a = bpx[x, y]
            if a < 200:
                continue
            sat = max(r, g, b) - min(r, g, b)
            is_seam = 32 <= x <= 46 and 39 <= y <= 55 and r < 140 and g < 145 and b < 160
            if sat > 36 or is_seam:
                cpx[x, y] = (r, g, b, 255)
                # Clone authentic spherical snow-white jade belly + titanium collar from base_master (zero flat patch!)
                if base_px is not None and base_px[x, y][3] >= 200:
                    bpx[x, y] = base_px[x, y]
                else:
                    # Smooth vertical spherical gradient fallback
                    t = max(0.0, min(1.0, (y - 38) / 17.0))
                    br = int(round(244 - 22 * t))
                    bg = int(round(248 - 17 * t))
                    bb = int(round(253 - 12 * t))
                    bpx[x, y] = (br, bg, bb, 255)
    return belly, cube


def _cycle_pi_cube_colors(cube: Image.Image, shift: int) -> Image.Image:
    out = cube.copy()
    px = out.load()
    bases = [(240, 126, 114), (246, 194, 74), (74, 158, 204)]
    for y in range(64):
        for x in range(64):
            r, g, b, a = px[x, y]
            if a < 200 or (max(r, g, b) - min(r, g, b)) <= 35:
                continue
            if b > r + 15:
                face = 2
            elif g > 140 and r > 170 and b < 120:
                face = 1
            else:
                face = 0
            nf = (face + shift) % 3
            lum = (r * 0.3 + g * 0.59 + b * 0.11) / 255.0
            bright = max(0.72, min(1.18, lum * 1.35))
            br, bg, bb = bases[nf]
            px[x, y] = (min(255, int(br * bright)), min(255, int(bg * bright)), min(255, int(bb * bright)), 255)
    return out


def anim_pi(master: Image.Image, frame: int, working: bool, base_master: Optional[Image.Image] = None) -> Image.Image:
    belly, cube = _extract_pi_cube_and_belly(master, base_master=base_master)
    if working:
        sq = [0, 1, 0, 0, 0, 0, 1, 0][frame]
        # Restrained lift (max -2px) keeps cube cleanly below y=36 ω smile & nose!
        cube_dy = [0, 1, -1, -2, -2, -1, 0, 0][frame]
        c_rot = [0, 0, 0, 1, 2, 2, 0, 0][frame]
        ear_dx = [0, -1, 0, 1, 1, 0, -1, 0][frame]

        # split_y=13 protects Pi's left ear hairclip (y=15..19) from shearing!
        im = wiggle_ears(breathe_squash(belly, sq), ear_dx, -ear_dx, split_y=13)
        if frame in (3, 4):
            im = apply_eye_expression(im, "happy", dy_offset=sq)
        elif frame == 7:
            im = apply_eye_expression(im, "blink", dy_offset=sq)

        cycled = _cycle_pi_cube_colors(cube, c_rot)
        im.alpha_composite(shift_sprite(cycled, 0, cube_dy))

        if frame == 3:
            draw_star4(im, 49, 36, 2, hx("#FFFFFF"), hx("#FFE38A"))
        elif frame == 4:
            draw_star4(im, 49, 41, 1, hx("#FFFFFF"), hx("#8ED2F2"))
    else:
        sq = 1 if frame in (3, 4) else 0
        r_ear = 1 if frame == 6 else 0
        im = wiggle_ears(breathe_squash(belly, sq), 0, r_ear, split_y=13)
        if frame == 5:
            im = apply_eye_expression(im, "blink", dy_offset=sq)
        idle_cube = shift_sprite(cube, 0, sq)
        # Subtle glossy diagonal sheen across cube faces on I1..I2 (gives Pi real idle charm on 3-mascot stage)
        if frame in (1, 2):
            cpx = idle_cube.load()
            diag = 80 if frame == 1 else 84
            for y in range(39, 55):
                for x in range(31, 47):
                    r, g, b, a = cpx[x, y]
                    if a > 200 and abs((x + y) - diag) <= 1:
                        cpx[x, y] = (min(255, r + 42), min(255, g + 42), min(255, b + 42), 255)
        im.alpha_composite(idle_cube)
    draw_shadow(im, 16, 61)
    return im


def draw_pixel_note(im: Image.Image, x: int, y: int, col: RGBA, hi: RGBA) -> None:
    blend_px(im, x, y + 4, col)
    blend_px(im, x + 1, y + 4, col)
    blend_px(im, x, y + 5, col)
    blend_px(im, x + 1, y + 5, hi)
    for sy in range(y, y + 5):
        blend_px(im, x + 2, sy, hi)
    blend_px(im, x + 3, y, hi)
    blend_px(im, x + 4, y + 1, col)
    blend_px(im, x + 3, y + 1, hi)


def anim_workbuddy(master: Image.Image, frame: int, working: bool, base_master: Optional[Image.Image] = None) -> Image.Image:
    if working:
        # Smooth symmetric beat starting/ending at neutral (eliminates 869px W7->W0 wrap snap!)
        dx = [0, -1, -1, 0, 0, 1, 1, 0][frame]
        sq = [0, 1, 0, 0, 0, 1, 0, 0][frame]
        # Follow-through ear tips on beat AFTER sway (never stacks with dx into a 2px shear notch!)
        l_ear = [0, 0, 0, -1, 0, 0, 0, 0][frame]
        r_ear = [0, 0, 0, 0, 0, 0, 0, 1][frame]

        im = shift_sprite(wiggle_ears(breathe_squash(master, sq), l_ear, r_ear, split_y=14), dx, 0)
        if frame in (1, 5):
            im = apply_eye_expression(im, "happy", dy_offset=sq, dx_offset=dx)

        px = im.load()
        if frame in (1, 2):
            for y in range(22, 36):
                for x in range(14, 27):
                    r, g, b, a = px[x, y]
                    if a > 200 and g > r + 20:
                        px[x, y] = (min(255, r + 52), min(255, g + 44), min(255, b + 44), 255)
            for wy in (26, 27, 28, 29):
                blend_px(im, 13 + dx, wy, hx("#7AFEE2", 200))
            blend_px(im, 14 + dx, 25, hx("#7AFEE2", 150))
            blend_px(im, 14 + dx, 30, hx("#7AFEE2", 150))
        elif frame in (5, 6):
            for y in range(22, 36):
                for x in range(42, 54):
                    r, g, b, a = px[x, y]
                    if a > 200 and g > r + 20:
                        px[x, y] = (min(255, r + 52), min(255, g + 44), min(255, b + 44), 255)
            for wy in (26, 27, 28, 29):
                blend_px(im, 50 + dx, wy, hx("#7AFEE2", 200))
            blend_px(im, 49 + dx, 25, hx("#7AFEE2", 150))
            blend_px(im, 49 + dx, 30, hx("#7AFEE2", 150))

        # Crisp readable floating mint notes (boosted trailing alpha for 38pt legibility)
        if frame == 2:
            draw_pixel_note(im, 6, 16, hx("#32D6B8"), hx("#C2FFF2"))
        elif frame == 3:
            draw_pixel_note(im, 4, 12, hx("#32D6B8", 225), hx("#C2FFF2", 235))
        elif frame == 4:
            draw_pixel_note(im, 3, 9, hx("#32D6B8", 165), hx("#C2FFF2", 175))
        elif frame == 6:
            draw_pixel_note(im, 53, 16, hx("#32D6B8"), hx("#C2FFF2"))
        elif frame == 7:
            draw_pixel_note(im, 55, 12, hx("#32D6B8", 225), hx("#C2FFF2", 235))
        elif frame == 0:
            draw_pixel_note(im, 56, 9, hx("#32D6B8", 165), hx("#C2FFF2", 175))
    else:
        sq = 1 if frame in (3, 4) else 0
        im = breathe_squash(master, sq)
        if frame == 5:
            im = apply_eye_expression(im, "blink", dy_offset=sq)
        # Gentle mint headphone glow breath (I1..I3) + charming tiny floating note on I2..I3
        if frame in (1, 2, 3):
            px = im.load()
            boost = 34 if frame == 2 else 18
            for y in range(22, 35):
                for x in list(range(15, 25)) + list(range(43, 52)):
                    r, g, b, a = px[x, y]
                    if a > 200 and g > r + 20:
                        px[x, y] = (min(255, r + boost), min(255, g + boost), min(255, b + boost), 255)
        if frame == 2:
            draw_pixel_note(im, 8, 17, hx("#32D6B8", 200), hx("#C2FFF2", 220))
        elif frame == 3:
            draw_pixel_note(im, 7, 14, hx("#32D6B8", 145), hx("#C2FFF2", 165))
    draw_shadow(im, 16, 61)
    return im


def anim_deepseek(master: Image.Image, frame: int, working: bool, base_master: Optional[Image.Image] = None) -> Image.Image:
    if working:
        sq = [0, 1, 0, 0, 0, 0, 1, 0][frame]
        im = breathe_squash(master, sq)
        if frame == 6:
            im = apply_eye_expression(im, "blink", dy_offset=sq)

        # Continuous unbroken mini-fountain strictly inside center ear gap (x=31..39, y=4..13) — ZERO ear collision!
        bx, by = 35, 13 + sq
        w0, w1, w2, w2f = hx("#FFFFFF"), hx("#9CEBFF"), hx("#47C0FF"), hx("#47C0FF", 165)

        if frame == 2:
            for (ox, oy, c) in [
                (0, 0, w1), (0, -1, w0), (0, -2, w0),
                (-1, -3, w1), (0, -3, w0), (1, -3, w1),
                (0, -4, w0),
            ]:
                blend_px(im, bx + ox, by + oy, c)
        elif frame == 3:
            for (ox, oy, c) in [
                (0, 0, w1), (0, -1, w0), (0, -2, w0), (0, -3, w0), (0, -4, w0),
                (-1, -5, w0), (0, -5, w1), (1, -5, w0),
                (-2, -6, w0), (2, -6, w0),
                (-3, -5, w1), (3, -5, w1),
            ]:
                blend_px(im, bx + ox, by + oy, c)
        elif frame == 4:
            for (ox, oy, c) in [
                (0, 0, w2), (0, -1, w1), (0, -2, w0), (0, -3, w0), (0, -4, w0),
                (-1, -5, w0), (0, -5, w0), (1, -5, w0),
                (-2, -6, w0), (-1, -6, w1), (1, -6, w1), (2, -6, w0),
                (-3, -6, w1), (3, -6, w1),
                (-4, -5, w2), (4, -5, w2),
                (-4, -4, w2f), (4, -4, w2f),
            ]:
                blend_px(im, bx + ox, by + oy, c)
        elif frame == 5:
            for (ox, oy, c) in [
                (0, -2, w1), (0, -3, w1),
                (-2, -6, w0), (-3, -6, w1), (2, -6, w0), (3, -6, w1),
                (-4, -5, w1), (4, -5, w1),
                (-4, -3, w2), (4, -3, w2),
                (-3, -4, w2f), (3, -4, w2f),
            ]:
                blend_px(im, bx + ox, by + oy, c)
        elif frame == 6:
            for (ox, oy, c) in [
                (-3, -4, w2f), (3, -4, w2f),
                (-4, -2, w2f), (4, -2, w2f),
            ]:
                blend_px(im, bx + ox, by + oy, c)

        if frame in (3, 4, 5, 6):
            wave_x = 18 + (frame - 3) * 8
            px = im.load()
            for y in range(36, 46):
                for x in range(max(15, wave_x - 2), min(50, wave_x + 3)):
                    r, g, b, a = px[x, y]
                    if a > 200 and b > r + 40:
                        px[x, y] = (min(255, r + 75), min(255, g + 85), min(255, b + 45), 255)
    else:
        sq = 1 if frame in (3, 4) else 0
        im = breathe_squash(master, sq)
        if frame == 5:
            im = apply_eye_expression(im, "blink", dy_offset=sq)
        # Cohesive cute 2x2 translucent water bubble rising cleanly from whale blowhole (no stray dust dots!)
        if frame == 1:
            blend_px(im, 35, 12 + sq, hx("#A8EBFF", 190))
            blend_px(im, 36, 12 + sq, hx("#FFFFFF", 210))
        elif frame == 2:
            blend_px(im, 35, 10 + sq, hx("#FFFFFF", 230))
            blend_px(im, 36, 10 + sq, hx("#A8EBFF", 210))
            blend_px(im, 35, 11 + sq, hx("#A8EBFF", 190))
            blend_px(im, 36, 11 + sq, hx("#5CC8FF", 180))
        elif frame == 3:
            blend_px(im, 34, 8 + sq, hx("#FFFFFF", 225))
            blend_px(im, 35, 8 + sq, hx("#A8EBFF", 200))
            blend_px(im, 34, 9 + sq, hx("#A8EBFF", 185))
            blend_px(im, 35, 9 + sq, hx("#5CC8FF", 165))
        elif frame == 4:
            blend_px(im, 34, 6 + sq, hx("#FFFFFF", 160))
            blend_px(im, 36, 7 + sq, hx("#A8EBFF", 145))
    draw_shadow(im, 16, 61)
    return im


def _draw_copilot_scarf(im: Image.Image, dy: int, phase: int, working: bool) -> None:
    """
    Draw Copilot's 3D-faithful crisp snow-white aviator silk scarf (#FFFFFF / #E6EFF8 / #BAC8DA)
    with a subtle dark-slate edge trim (#465063) — eliminating the old strobing black-and-white zebra stripes.
    """
    sy = 38 + dy
    c_hi = hx("#FFFFFF")
    c_mid = hx("#E6EFF8")
    c_sh = hx("#BAC8DA")
    c_trim = hx("#4B566B")
    if working:
        waves = [
            [0, 0, -1, -1, 0, 1, 1, 0, -1, -1],
            [0, -1, -1, 0, 1, 1, 0, -1, -1, 0],
            [0, -1, 0, 1, 1, 0, -1, -1, 0, 1],
            [0, 0, 1, 1, 0, -1, -1, 0, 1, 1],
        ][phase % 4]
        for i, wy in enumerate(waves):
            x = 20 - i
            y = sy + wy
            # Silky 3px-tall fluttering white scarf with subtle shading & bottom slate piping
            blend_px(im, x, y - 1, c_hi if i < 7 else c_mid)
            blend_px(im, x, y, c_hi if (i + phase) % 3 != 0 else c_mid)
            blend_px(im, x, y + 1, c_sh if i < 8 else c_mid)
            if i < 8:
                blend_px(im, x, y + 2, c_trim)
        # Soft swallowtail tips at far left
        tip_y = sy + waves[-1]
        blend_px(im, 10, tip_y - 1, c_mid)
        blend_px(im, 10, tip_y + 1, c_sh)
    else:
        sway = 1 if phase in (2, 3, 4) else 0
        pts = [
            (20, sy), (19, sy + 1), (18, sy + 1), (17, sy + 2),
            (16, sy + 2), (15 - sway, sy + 3), (14 - sway, sy + 3),
        ]
        for i, (x, y) in enumerate(pts):
            blend_px(im, x, y, c_hi if i < 5 else c_mid)
            blend_px(im, x, y + 1, c_mid if i < 5 else c_sh)
            if i < 6:
                blend_px(im, x, y + 2, c_trim)


def anim_copilot(master: Image.Image, frame: int, working: bool, base_master: Optional[Image.Image] = None) -> Image.Image:
    if working:
        cruise_dy = [0, 0, -1, -1, 0, 0, -1, 0][frame]
        ear_dx = [0, -1, -1, 0, 0, -1, -1, 0][frame]
        im = shift_sprite(wiggle_ears(master, ear_dx, ear_dx, split_y=14), 0, cruise_dy)

        if frame == 6:
            im = apply_eye_expression(im, "blink", dy_offset=cruise_dy)

        _draw_copilot_scarf(im, cruise_dy, frame, working=True)

        # Diagonal specular glint strictly clipped inside the two dark aviator goggle lenses
        if frame in (2, 3, 4):
            step = frame - 2
            for (lx0, lx1) in ((29, 33), (40, 43)):
                for k in range(3):
                    gx = lx0 + step + k
                    gy = 24 - k + cruise_dy
                    if lx0 <= gx <= lx1 and (22 + cruise_dy) <= gy <= (24 + cruise_dy):
                        blend_px(im, gx, gy, hx("#FFFFFF", 225))

        # Delicate translucent slipstream curve behind scarf/helmet (replaces 1px dead-pixel horizontal bars)
        if frame in (2, 3):
            blend_px(im, 49, 17 + cruise_dy, hx("#DCE6F2", 140))
            blend_px(im, 50, 16 + cruise_dy, hx("#FFFFFF", 160))
            blend_px(im, 51, 16 + cruise_dy, hx("#DCE6F2", 110))
        elif frame in (4, 5):
            blend_px(im, 49, 31 + cruise_dy, hx("#DCE6F2", 130))
            blend_px(im, 50, 30 + cruise_dy, hx("#FFFFFF", 150))
            blend_px(im, 51, 30 + cruise_dy, hx("#9FB0C8", 100))

        if cruise_dy < 0:
            draw_shadow(im, 13, 61, hx("#1A2333", 52), airborne=True)
        else:
            draw_shadow(im, 16, 61)
        return im

    sq = 1 if frame in (3, 4) else 0
    im = breathe_squash(master, sq)
    if frame == 5:
        im = apply_eye_expression(im, "blink", dy_offset=sq)
    if frame == 6:
        blend_px(im, 30, 22 + sq, hx("#FFFFFF", 220))
        blend_px(im, 41, 22 + sq, hx("#FFFFFF", 200))
    _draw_copilot_scarf(im, sq, frame, working=False)
    draw_shadow(im, 16, 61)
    return im


AnimFn = Callable[[Image.Image, int, bool, Optional[Image.Image]], Image.Image]

REGISTRY: List[Tuple[str, str, str, AnimFn]] = [
    ("antigravity", "01_antigravity", "Antigravity", anim_antigravity),
    ("claude-code", "02_claude", "Claude Code", anim_claude),
    ("codex", "03_codex", "Codex", anim_codex),
    ("pi", "04_pi", "Pi", anim_pi),
    ("workbuddy", "05_workbuddy", "WorkBuddy", anim_workbuddy),
    ("dsh", "06_dsh", "DeepSeek", anim_deepseek),
    ("copilot", "07_copilot", "Copilot", anim_copilot),
    ("base", "00_base", "Yushou Base", anim_base),
]

SLUG_TO_ENTRY = {slug: (mid, name, fn) for slug, mid, name, fn in REGISTRY}


def _load_canonical_base_master(
    src_path: Path,
    crop_box: Tuple[int, int, int, int] = DEFAULT_PIXEL_CROP,
    unify_face: bool = True,
) -> Optional[Image.Image]:
    """Resolve canonical 64x64 Base Yushou master (with titanium collar) for belly/collar cloning."""
    search_dirs = [
        src_path.parent,
        Path(__file__).resolve().parents[2] / "assets/brand/yushou-px64-masters",
    ]
    for d in search_dirs:
        if not d.is_dir():
            continue
        found = _resolve_master_file(d, "base", "00_base")
        if found is not None:
            bm = snap_1024_to_64(found, crop_box=crop_box)
            if unify_face:
                bm = unify_face_canonical(bm, "00_base")
            bm = refine_master_bible_fidelity(bm, "00_base", base_master=None)
            return bm
    return None


def build_sprite_strips(
    src_path: Path,
    slug: str,
    crop_box: Tuple[int, int, int, int] = DEFAULT_PIXEL_CROP,
    unify_face: bool = True,
    base_master: Optional[Image.Image] = None,
) -> Tuple[Image.Image, Image.Image, List[Image.Image], List[Image.Image]]:
    """
    Snap a 1024x1024 (or direct 64x64) Hi-Bit pixel master to 64x64, unify canonical face,
    apply Official 3D Design Bible fidelity refinements, and render 8-frame `work` (7.5 FPS)
    + `idle` (2.5 FPS) 512x64 RGBA strips.
    """
    entry = SLUG_TO_ENTRY.get(slug)
    mid = entry[0] if entry else slug
    anim_fn = entry[2] if entry else anim_base

    if base_master is None and mid in ("03_codex", "04_pi", "07_copilot"):
        base_master = _load_canonical_base_master(src_path, crop_box=crop_box, unify_face=unify_face)

    master = snap_1024_to_64(src_path, crop_box=crop_box)
    if slug == "antigravity" or mid == "01_antigravity":
        master = cool_jade_normalize_agy(master)
    if unify_face:
        master = unify_face_canonical(master, mid)
    master = refine_master_bible_fidelity(master, mid, base_master=base_master)

    work_strip = Image.new("RGBA", (64 * 8, 64), T)
    idle_strip = Image.new("RGBA", (64 * 8, 64), T)
    wframes: List[Image.Image] = []
    iframes: List[Image.Image] = []
    for frame in range(8):
        wf = anim_fn(master, frame, True, base_master)
        idf = anim_fn(master, frame, False, base_master)
        work_strip.paste(wf, (frame * 64, 0))
        idle_strip.paste(idf, (frame * 64, 0))
        wframes.append(wf)
        iframes.append(idf)
    return work_strip, idle_strip, wframes, iframes


def save_audit_sheet(
    rows: Sequence[Tuple[str, List[Image.Image], List[Image.Image]]],
    out_path: Path,
) -> None:
    cell = 96
    pad = 8
    label_w = 128
    sheet = Image.new("RGBA", (label_w + 9 * (cell + pad) + pad, len(rows) * (cell + pad) + 46), hx("#06070A"))
    draw = ImageDraw.Draw(sheet)
    draw.text(
        (16, 12),
        "Yushou 64x64 Hi-Bit Pixel Sprites - Work (F0..F7 @ 7.5 FPS) + Idle Blink (I5 @ 2.5 FPS)",
        fill=hx("#DCE8F5"),
    )
    for r, (name, wframes, iframes) in enumerate(rows):
        y = 40 + r * (cell + pad)
        draw.rectangle([10, y, sheet.width - 10, y + cell], fill=hx("#000000"), outline=hx("#1C222E"))
        draw.text((16, y + 40), name, fill=hx("#F2F7FC"))
        for f, fr in enumerate(wframes):
            x = label_w + f * (cell + pad)
            sheet.alpha_composite(fr.resize((cell, cell), Image.Resampling.NEAREST), (x, y))
            if r == 0:
                draw.text((x + 38, 26), f"F{f}", fill=hx("#7E90A8"))
        ix = label_w + 8 * (cell + pad)
        sheet.alpha_composite(iframes[5].resize((cell, cell), Image.Resampling.NEAREST), (ix, y))
        if r == 0:
            draw.text((ix + 24, 26), "Idle F5", fill=hx("#5EEAD4"))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path)


def _resolve_master_file(masters_dir: Path, slug: str, mid: str) -> Optional[Path]:
    candidates = [
        masters_dir / f"{mid}_1024.png",
        masters_dir / f"{mid}_64.png",
        masters_dir / f"{slug}_1024.png",
        masters_dir / f"{slug}_64.png",
        masters_dir / f"pixel_{slug}_1024.png",
        masters_dir / f"{slug}.png",
    ]
    for p in candidates:
        if p.exists():
            return p
    return None


def _run_extract_3d(args: argparse.Namespace) -> int:
    if not args.input:
        print("error: --extract-3d requires --input <file-or-dir>", file=sys.stderr)
        return 2
    src = Path(args.input)
    if not src.exists():
        print(f"error: input path does not exist: {src}", file=sys.stderr)
        return 2

    bg_rgb = parse_rgb_hex(args.bg_color)
    crop_box = tuple(args.crop_3d)  # type: ignore[assignment]
    out_arg = Path(args.output) if args.output else None
    install_dir = Path(args.install_dir) if args.install_dir else None

    if src.is_file():
        files = [src]
    else:
        files = sorted(p for p in src.iterdir() if p.is_file() and p.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"})
    if not files:
        print(f"error: no image files found under {src}", file=sys.stderr)
        return 2

    for fpath in files:
        extracted = extract_3d_master(
            fpath,
            bg_rgb=bg_rgb,
            tolerance=args.tolerance,
            clear_cavities=args.clear_cavities,
            crop_box=crop_box,
            out_size=args.size_3d,
        )
        slug = args.slug if (args.slug and src.is_file()) else fpath.stem
        if out_arg is not None:
            dest = out_arg if (src.is_file() and out_arg.suffix.lower() == ".png") else (out_arg / f"{fpath.stem}_extracted.png")
            dest.parent.mkdir(parents=True, exist_ok=True)
            extracted.save(dest)
            print(f"[3D] {fpath.name} -> {dest} ({extracted.size[0]}x{extracted.size[1]})")
        if install_dir is not None:
            install_dir.mkdir(parents=True, exist_ok=True)
            inst = install_dir / f"agent_mascot_{slug}.png"
            extracted.save(inst)
            print(f"[3D install] -> {inst}")
        if out_arg is None and install_dir is None:
            dest = fpath.with_name(f"{fpath.stem}_512.png")
            extracted.save(dest)
            print(f"[3D] {fpath.name} -> {dest} ({extracted.size[0]}x{extracted.size[1]})")
    return 0


def _run_build_pixels(args: argparse.Namespace) -> int:
    crop_box = tuple(args.crop_pixel)  # type: ignore[assignment]
    out_dir = Path(args.out_dir) if args.out_dir else (Path.cwd() / "yushou_px64_sprites")
    install_dir = Path(args.install_dir) if args.install_dir else None

    targets: List[Tuple[str, str, Path]] = []
    if args.input:
        src = Path(args.input)
        if not src.exists():
            print(f"error: --input file does not exist: {src}", file=sys.stderr)
            return 2
        slug = args.slug or src.stem.removesuffix("_1024")
        entry = SLUG_TO_ENTRY.get(slug)
        display_name = entry[1] if entry else slug
        targets.append((slug, display_name, src))
    elif args.masters_dir:
        masters_dir = Path(args.masters_dir)
        if not masters_dir.is_dir():
            print(f"error: --masters-dir is not a directory: {masters_dir}", file=sys.stderr)
            return 2
        wanted = set(args.slugs) if args.slugs else None
        for slug, mid, display_name, _ in REGISTRY:
            if wanted is not None and slug not in wanted:
                continue
            found = _resolve_master_file(masters_dir, slug, mid)
            if found is None:
                print(f"warn: missing 1024px master for {slug} ({mid}_1024.png) in {masters_dir}", file=sys.stderr)
                continue
            targets.append((slug, display_name, found))
        # Also include any requested custom slug not in REGISTRY
        if wanted:
            for custom in sorted(wanted - set(SLUG_TO_ENTRY)):
                found = _resolve_master_file(masters_dir, custom, custom)
                if found is None:
                    print(f"error: missing 1024px master for custom slug {custom} in {masters_dir}", file=sys.stderr)
                    return 2
                targets.append((custom, custom, found))
    else:
        print("error: --build-pixels requires either --masters-dir <dir> or --input <file> [--slug <slug>]", file=sys.stderr)
        return 2

    if not targets:
        print("error: no matching pixel masters found to build", file=sys.stderr)
        return 2

    out_dir.mkdir(parents=True, exist_ok=True)
    if install_dir is not None:
        install_dir.mkdir(parents=True, exist_ok=True)

    audit_rows: List[Tuple[str, List[Image.Image], List[Image.Image]]] = []
    for slug, display_name, src_path in targets:
        work_strip, idle_strip, wframes, iframes = build_sprite_strips(
            src_path,
            slug=slug,
            crop_box=crop_box,
            unify_face=not args.skip_face_unify,
        )
        work_name = f"agent_pixel_{slug}_work.png"
        idle_name = f"agent_pixel_{slug}_idle.png"

        work_out = out_dir / work_name
        idle_out = out_dir / idle_name
        work_strip.save(work_out)
        idle_strip.save(idle_out)
        print(f"[px64] {slug:<12} -> {work_out} & {idle_out} (512x64, 8 frames)")

        if install_dir is not None:
            shutil.copyfile(work_out, install_dir / work_name)
            shutil.copyfile(idle_out, install_dir / idle_name)
            print(f"[px64 install] -> {install_dir / work_name}, {install_dir / idle_name}")

        audit_rows.append((display_name, wframes, iframes))

    if args.audit_sheet:
        audit_path = Path(args.audit_sheet)
        save_audit_sheet(audit_rows, audit_path)
        print(f"[audit] saved contact sheet -> {audit_path}")

    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Yushou (玉守) 3D figurine extractor & 64x64 dual-state pixel sprite builder."
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--extract-3d",
        action="store_true",
        help="Extract flat #1E222A 3D figurine master(s) into 512x512 RGBA PNGs.",
    )
    mode.add_argument(
        "--build-pixels",
        action="store_true",
        help="Snap 1024x1024 Hi-Bit pixel master(s) to 64x64, unify faces, and render work/idle 512x64 strips.",
    )

    parser.add_argument("--input", help="Input file (or directory for --extract-3d).")
    parser.add_argument("--output", help="Output file or directory for --extract-3d.")
    parser.add_argument("--masters-dir", help="Directory containing 1024x1024 pixel masters (<mid>_1024.png or <slug>_1024.png).")
    parser.add_argument("--out-dir", help="Output directory for generated 512x64 sprite strips (default: ./yushou_px64_sprites).")
    parser.add_argument("--install-dir", help="Optional bundle resource directory (e.g. macos/Resources) to install generated PNGs.")
    parser.add_argument("--slug", help="Agent slug (e.g. antigravity, claude-code, base, or a new agent slug) for single-file mode.")
    parser.add_argument("--slugs", nargs="+", help="Subset of agent slugs to build when using --masters-dir.")

    # 3D extraction options
    parser.add_argument("--bg-color", default=DEFAULT_BG_HEX, help=f"Flat backdrop hex color (default: {DEFAULT_BG_HEX}).")
    parser.add_argument("--tolerance", type=int, default=28, help="Per-channel backdrop match tolerance (default: 28).")
    parser.add_argument(
        "--clear-cavities",
        action="store_true",
        help="Also clear enclosed backdrop cavities outside the face-safe bounding box.",
    )
    parser.add_argument(
        "--crop-3d",
        nargs=4,
        type=int,
        default=list(DEFAULT_3D_CROP),
        metavar=("X0", "Y0", "X1", "Y1"),
        help=f"1024-space crop box before resizing 3D master (default: {DEFAULT_3D_CROP}).",
    )
    parser.add_argument("--size-3d", type=int, default=DEFAULT_3D_SIZE, help=f"Output square size for 3D master (default: {DEFAULT_3D_SIZE}).")

    # Pixel pipeline options
    parser.add_argument(
        "--crop-pixel",
        nargs=4,
        type=int,
        default=list(DEFAULT_PIXEL_CROP),
        metavar=("X0", "Y0", "X1", "Y1"),
        help=f"1024-space headroom crop box before snapping to 64x64 (default: {DEFAULT_PIXEL_CROP}).",
    )
    parser.add_argument(
        "--skip-face-unify",
        action="store_true",
        help="Skip canonical 3D-faithful eye/nose/smile/cheek unification.",
    )
    parser.add_argument("--audit-sheet", help="Optional path to save a 96px Retina contact sheet (F0..F7 + Idle F5).")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.extract_3d:
        return _run_extract_3d(args)
    return _run_build_pixels(args)


if __name__ == "__main__":
    raise SystemExit(main())
