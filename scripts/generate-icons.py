"""Generate original geometric CourseSync PNG icons (16, 32, 48, 128px) using pure stdlib zlib/struct."""
import os
import struct
import zlib
import math

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "public", "icons")
os.makedirs(OUT_DIR, exist_ok=True)


def write_png(path, width, height, rgba_rows):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = bytearray()
    for row in rgba_rows:
        raw.append(0)
        raw.extend(row)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def render_icon(size):
    rows = []
    cx, cy = (size - 1) / 2.0, (size - 1) / 2.0
    radius = size * 0.46
    corner_r = size * 0.22

    for y in range(size):
        row = bytearray()
        for x in range(size):
            # Rounded square SDF
            dx = abs(x - cx) - (radius - corner_r)
            dy = abs(y - cy) - (radius - corner_r)
            sdf = math.hypot(max(dx, 0.0), max(dy, 0.0)) + min(max(dx, dy), 0.0) - corner_r

            if sdf > 1.0:
                row.extend((0, 0, 0, 0))
                continue

            alpha = int(max(0.0, min(1.0, 0.5 - sdf)) * 255)
            # Rich slate-indigo gradient background (distinct from UCL purple & Moodle orange)
            t = (x + y) / (2.0 * size)
            r = int(28 + t * 24)
            g = int(68 + t * 52)
            b = int(148 + t * 62)

            # Normalized coords [-1, 1]
            nx = (x - cx) / (size * 0.5)
            ny = (y - cy) / (size * 0.5)

            # Stylized folder + sync ring motif
            dist = math.hypot(nx, ny)
            angle = math.atan2(ny, nx)

            # Outer sync arc
            in_ring = (0.42 <= dist <= 0.58) and not (-0.35 < angle < 0.25 or 2.75 < abs(angle))
            # Inner clean document/stack bars
            in_bar1 = (-0.28 <= nx <= 0.28) and (-0.22 <= ny <= -0.10)
            in_bar2 = (-0.28 <= nx <= 0.16) and (-0.02 <= ny <= 0.10)
            in_bar3 = (-0.28 <= nx <= 0.24) and (0.18 <= ny <= 0.30)

            if in_ring:
                r, g, b = 125, 224, 255  # bright sky cyan sync arc
            elif in_bar1 or in_bar2 or in_bar3:
                r, g, b = 248, 250, 252  # crisp white document stack

            row.extend((r, g, b, alpha))
        rows.append(row)
    return rows


for sz in (16, 32, 48, 128):
    write_png(os.path.join(OUT_DIR, f"icon{sz}.png"), sz, sz, render_icon(sz))
    print(f"Generated icon{sz}.png")
