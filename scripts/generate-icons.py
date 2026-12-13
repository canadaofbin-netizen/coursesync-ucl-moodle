"""Generate crisp CourseSync UCL Slim-Plinth PNG icons, profile avatars, and minimal store promo tiles."""
import os
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ICONS_DIR = os.path.join(ROOT, "public", "icons")
STORE_DIR = os.path.join(ROOT, "docs", "store-assets")
os.makedirs(ICONS_DIR, exist_ok=True)
os.makedirs(STORE_DIR, exist_ok=True)

INK = (24, 24, 27, 255)        # #18181b
PLUM = (91, 33, 102, 255)      # #5b2166 (UCL-inspired deep plum)
TILE_BG = (248, 248, 249, 255) # #f8f8f9
TILE_RIM = (228, 228, 231, 255)# #e4e4e7
PAGE_BG = (246, 247, 248, 255) # #f6f7f8
WHITE = (255, 255, 255, 255)
MUTED = (113, 113, 122, 255)   # #71717a
SUBTLE = (250, 250, 250, 255)  # #fafafa

FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT_REG = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
FONT_MONO = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"


def draw_ucl_slim_mark(d: ImageDraw.ImageDraw, ox: float, oy: float, s: float, plum_l: bool = False):
    """Draw the crisp geometric portico + 3 pillars + slim extended U C L foundation plinth inside [ox, oy, ox+s, oy+s]."""
    # Pediment roof (bold classical triangle)
    ped = [
        (ox + 0.14 * s, oy + 0.285 * s),
        (ox + 0.50 * s, oy + 0.125 * s),
        (ox + 0.86 * s, oy + 0.285 * s),
    ]
    d.polygon(ped, fill=INK)

    # 3 tall vertical pillars (left, middle ink; right UCL plum)
    py0 = oy + 0.325 * s
    py1 = oy + 0.690 * s
    pillars = [
        (0.185, 0.325, INK),
        (0.430, 0.570, INK),
        (0.675, 0.815, PLUM),
    ]
    for x0, x1, col in pillars:
        d.rectangle([ox + x0 * s, py0, ox + x1 * s, py1], fill=col)

    # Slim, ultra-wide geometric U C L foundation plinth directly beneath the 3 pillars
    ly0 = oy + 0.740 * s
    ly1 = oy + 0.865 * s
    st = 0.036 * s  # crisp stroke thickness

    # U: [0.14 .. 0.355]
    ux0, ux1 = ox + 0.140 * s, ox + 0.355 * s
    d.rectangle([ux0, ly0, ux0 + st, ly1], fill=INK)
    d.rectangle([ux1 - st, ly0, ux1, ly1], fill=INK)
    d.rectangle([ux0, ly1 - st, ux1, ly1], fill=INK)

    # C: [0.392 .. 0.608]
    cx0, cx1 = ox + 0.392 * s, ox + 0.608 * s
    d.rectangle([cx0, ly0, cx0 + st, ly1], fill=INK)
    d.rectangle([cx0, ly0, cx1, ly0 + st], fill=INK)
    d.rectangle([cx0, ly1 - st, cx1, ly1], fill=INK)

    # L: [0.645 .. 0.860]
    lx0, lx1 = ox + 0.645 * s, ox + 0.860 * s
    l_col = PLUM if plum_l else INK
    d.rectangle([lx0, ly0, lx0 + st, ly1], fill=l_col)
    d.rectangle([lx0, ly1 - st, lx1, ly1], fill=l_col)


def render_tile_icon(size: int, plum_l: bool = False) -> Image.Image:
    """Rounded-square off-white tile with transparent corners — pops cleanly on both light & dark toolbars."""
    ss = max(512, size * 4)
    img = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    pad = ss * 0.03
    rad = ss * 0.21
    rim_w = max(2, int(ss * 0.016))
    d.rounded_rectangle([pad, pad, ss - pad, ss - pad], radius=rad, fill=TILE_BG, outline=TILE_RIM, width=rim_w)
    # Slight inner scale so mark breathes nicely inside rounded tile
    inset = ss * 0.09
    draw_ucl_slim_mark(d, inset, inset, ss - 2 * inset, plum_l=plum_l)
    return img.resize((size, size), Image.LANCZOS)


def render_profile_square(size: int, plum_l: bool = False) -> Image.Image:
    """Full-bleed off-white square for GitHub circular profile & Google OAuth 120x120."""
    ss = max(1024, size * 2)
    img = Image.new("RGBA", (ss, ss), PAGE_BG)
    d = ImageDraw.Draw(img)
    inset = ss * 0.14  # generous padding so circular avatar crop never clips pediment or U/L corners
    draw_ucl_slim_mark(d, inset, inset, ss - 2 * inset, plum_l=plum_l)
    return img.resize((size, size), Image.LANCZOS).convert("RGB")


def render_promo_small() -> Image.Image:
    w, h = 440, 280
    img = Image.new("RGBA", (w, h), PAGE_BG)
    d = ImageDraw.Draw(img)

    # Clean white card container
    d.rounded_rectangle([18, 18, w - 18, h - 18], radius=12, fill=WHITE, outline=TILE_RIM, width=1)

    icon = render_tile_icon(76)
    img.paste(icon, (38, 44), icon)

    f_title = ImageFont.truetype(FONT_BOLD, 28)
    f_sub = ImageFont.truetype(FONT_REG, 14)
    f_mono = ImageFont.truetype(FONT_MONO, 11)

    d.text((128, 52), "CourseSync", fill=INK, font=f_title)
    d.text((130, 88), "for UCL Moodle (Unofficial)", fill=MUTED, font=f_sub)

    # Clean folder snippet bar
    d.rounded_rectangle([38, 146, w - 38, h - 38], radius=8, fill=SUBTLE, outline=TILE_RIM, width=1)
    lines = [
        "UCL_Moodle_Sync / 2026-27 /",
        "  BASC0047 - Machine Reasoning /",
        "    01 Lectures / Week 01 / Lecture 01.pdf",
        "    02 Readings / Week 01 / Paper.pdf",
    ]
    y = 158
    for idx, line in enumerate(lines):
        d.text((52, y), line, fill=INK if idx < 2 else MUTED, font=f_mono)
        y += 19
    return img.convert("RGB")


def render_promo_marquee() -> Image.Image:
    w, h = 1400, 560
    img = Image.new("RGBA", (w, h), PAGE_BG)
    d = ImageDraw.Draw(img)

    # Left column: icon + calm human headline
    icon = render_tile_icon(112)
    img.paste(icon, (96, 118), icon)

    f_h1 = ImageFont.truetype(FONT_BOLD, 56)
    f_sub = ImageFont.truetype(FONT_REG, 24)
    f_body = ImageFont.truetype(FONT_REG, 20)
    f_card_title = ImageFont.truetype(FONT_BOLD, 17)
    f_mono = ImageFont.truetype(FONT_MONO, 16)
    f_small = ImageFont.truetype(FONT_REG, 15)

    d.text((232, 124), "CourseSync", fill=INK, font=f_h1)
    d.text((234, 192), "for UCL Moodle (Unofficial)", fill=MUTED, font=f_sub)

    d.text((98, 282), "Saves your enrolled UCL Moodle slides, readings,", fill=INK, font=f_body)
    d.text((98, 314), "and coursework into one tidy folder every morning.", fill=INK, font=f_body)

    # Quiet factual footer line (zero slogans/pills)
    d.text((98, 396), "Smart year & course folders  ·  One PDF per lecture  ·  Local or Google Drive", fill=MUTED, font=f_small)
    d.text((98, 430), "coursesync.me  ·  Chrome & Microsoft Edge", fill=MUTED, font=f_small)

    # Right column: crisp folder-tree preview card
    cx0, cy0, cx1, cy1 = 760, 84, 1306, 476
    d.rounded_rectangle([cx0, cy0, cx1, cy1], radius=12, fill=WHITE, outline=TILE_RIM, width=1)
    d.text((cx0 + 28, cy0 + 24), "Organized automatically every day", fill=INK, font=f_card_title)
    d.line([(cx0 + 28, cy0 + 58), (cx1 - 28, cy0 + 58)], fill=TILE_RIM, width=1)

    tree = [
        ("UCL_Moodle_Sync/", INK),
        ("  2026-27/", INK),
        ("    BASC0047 - Machine Reasoning/", INK),
        ("      00 Course Info/", MUTED),
        ("        Module Syllabus.pdf", INK),
        ("      01 Lectures/", MUTED),
        ("        Week 01 - Foundations/", MUTED),
        ("          Lecture 01.pdf", INK),
        ("      02 Readings/", MUTED),
        ("        Week 01 - Foundations/", MUTED),
        ("          Russell Norvig Ch1.pdf", INK),
        ("      03 Labs & Data/", MUTED),
        ("        experiment_data.csv", INK),
        ("      04 Assessments/", MUTED),
        ("        Coursework 01 - Brief.pdf", INK),
    ]
    y = cy0 + 74
    for text, col in tree:
        d.text((cx0 + 28, y), text, fill=col, font=f_mono)
        y += 20

    return img.convert("RGB")


def main():
    for sz in (16, 32, 48, 128):
        out = os.path.join(ICONS_DIR, f"icon{sz}.png")
        render_tile_icon(sz).save(out, optimize=True)
        print(f"Generated {out}")

    render_tile_icon(128).save(os.path.join(STORE_DIR, "store_icon_128x128.png"), optimize=True)
    render_tile_icon(300).save(os.path.join(STORE_DIR, "edge_logo_300x300.png"), optimize=True)
    render_promo_small().save(os.path.join(STORE_DIR, "promo_small_440x280.png"), optimize=True)
    render_promo_marquee().save(os.path.join(STORE_DIR, "promo_marquee_1400x560.png"), optimize=True)
    print("Generated store icons & promo tiles in", STORE_DIR)

    # Also export crisp profile avatars if ARTIFACT_DIR is set
    art_dir = os.environ.get("COURSESYNC_ARTIFACT_DIR")
    if art_dir and os.path.isdir(art_dir):
        render_profile_square(512, plum_l=False).save(os.path.join(art_dir, "profile_github_512x512.png"), optimize=True)
        render_profile_square(512, plum_l=True).save(os.path.join(art_dir, "profile_github_plum_l_512x512.png"), optimize=True)
        render_profile_square(120, plum_l=False).save(os.path.join(art_dir, "oauth_logo_120x120.png"), optimize=True)
        render_tile_icon(128).save(os.path.join(art_dir, "store_icon_128x128.png"), optimize=True)
        render_promo_small().save(os.path.join(art_dir, "promo_small_440x280.png"), optimize=True)
        render_promo_marquee().save(os.path.join(art_dir, "promo_marquee_1400x560.png"), optimize=True)
        print("Exported profile avatars & store assets to", art_dir)


if __name__ == "__main__":
    main()
