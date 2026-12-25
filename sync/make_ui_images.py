"""One-off developer tool: draws the app's fixed Persian labels and UI shapes.

Usage: python sync/make_ui_images.py images/ui
Everything is drawn in white so the app can tint it. Icons are from Lucide.
"""

import io
import sys
from pathlib import Path

from PIL import Image, ImageDraw

from titles import render_text

ICONS = Path(__file__).parent / "icons"
TABS = {
    "videos": ("ویدیوها", "square-play"),
    "live": ("پخش زنده", "radio"),
    "shorts": ("کلیپ‌های کوتاه", "clapperboard"),
    "playlists": ("لیست‌های پخش", "list-video"),
}
MESSAGES = {
    "empty": (["هنوز ویدیویی در این بخش نیست"], "video-off"),
    "load_error": (["فهرست دریافت نشد", "اتصال اینترنت را بررسی کنید و برای تلاش دوباره OK را بزنید"], "wifi-off"),
}
TOASTS = {
    "play_error": ("پخش این ویدیو با خطا مواجه شد. لطفاً دوباره تلاش کنید", "triangle-alert"),
    "unavailable": ("این ویدیو هنوز برای پخش آماده نشده است", "triangle-alert"),
}


def icon(name, size):
    return Image.open(ICONS / f"{name}.png").convert("RGBA").resize((size, size), Image.LANCZOS)


def label(text, size):
    """Returns one line of text, trimmed to its drawn width."""
    image = Image.open(io.BytesIO(render_text(text, 1200, int(size * 1.6), size, 1, "right")))
    left, _, right, _ = image.getbbox()
    return image.crop((left, 0, right, image.height))


def icon_and_label(text, icon_name, width, height, size):
    """Icon to the right of its label, which is the reading order in Persian."""
    words, mark = label(text, size), icon(icon_name, int(size * 1.2))
    gap = 16
    total = words.width + gap + mark.width
    if total > width:
        raise ValueError(f"{text!r} needs {total}px but has {width}px")
    image = Image.new("RGBA", (width, height))
    left = (width - total) // 2
    top, bottom = words.getbbox()[1], words.getbbox()[3]
    # Descending letters and dots pull the measured centre down, so lower the words.
    image.alpha_composite(words, (left, (height - bottom - top) // 2 + 4))
    image.alpha_composite(mark, (left + words.width + gap, (height - mark.height) // 2))
    return image


def message(lines, icon_name):
    image = Image.new("RGBA", (1200, 260))
    image.alpha_composite(icon(icon_name, 96), ((1200 - 96) // 2, 0))
    for index, line in enumerate(lines):
        words = label(line, 36)
        image.alpha_composite(words, ((1200 - words.width) // 2, 128 + index * 60))
    return image


def rounded(size, radius, stroke=0):
    big = Image.new("L", (size * 4, size * 4))
    box = (0, 0, size * 4 - 1, size * 4 - 1)
    if stroke:
        ImageDraw.Draw(big).rounded_rectangle(box, radius * 4, outline=255, width=stroke * 4)
    else:
        ImageDraw.Draw(big).rounded_rectangle(box, radius * 4, fill=255)
    image = Image.new("RGBA", (size, size), "white")
    image.putalpha(big.resize((size, size), Image.LANCZOS))
    return image


def nine_patch(shape):
    """Adds Roku's 1px guide border, marking the centre as the stretchable part."""
    size = shape.width
    image = Image.new("RGBA", (size + 2, size + 2))
    image.paste(shape, (1, 1))
    middle = size // 2
    for offset in (middle, middle + 1):
        image.putpixel((offset, 0), (0, 0, 0, 255))
        image.putpixel((0, offset), (0, 0, 0, 255))
    return image


def shade():
    """Darkens the backdrop enough for white text over any picture."""
    image = Image.new("RGBA", (16, 270))
    for y in range(270):
        alpha = round(255 * (0.74 + 0.18 * y / 269))
        image.paste((11, 14, 16, alpha), (0, y, 16, y + 1))
    return image


def badge(icon_name, size, icon_size):
    image = Image.new("RGBA", (size, size), (11, 14, 16, 0))
    disc = rounded(size, size // 2).getchannel("A").point(lambda a: a * 80 // 100)
    image.paste((11, 14, 16), (0, 0, size, size), disc)
    image.putalpha(disc)
    offset = (size - icon_size) // 2
    nudge = 3 if icon_name == "play" else 0
    image.alpha_composite(icon(icon_name, icon_size), (offset + nudge, offset))
    return image


def main(out):
    out.mkdir(parents=True, exist_ok=True)
    images = {f"tab_{k}": icon_and_label(*v, 310, 72, 32) for k, v in TABS.items()}
    images |= {f"message_{k}": message(*v) for k, v in MESSAGES.items()}
    images |= {f"toast_{k}": icon_and_label(*v, 1000, 88, 34) for k, v in TOASTS.items()}
    images |= {
        "pill.9": nine_patch(rounded(48, 12)),
        "ring.9": nine_patch(rounded(48, 4, stroke=8)),
        "shade": shade(),
        "badge_play": badge("play", 64, 32),
        "badge_list": badge("list-video", 64, 36),
        "back_hint": icon_and_label("بازگشت", "arrow-left", 200, 72, 30),
        "playlist": icon("list-video", 48),
        "more": icon("chevron-down", 48),
    }
    for name, image in images.items():
        image.save(out / f"{name}.png", optimize=True)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
