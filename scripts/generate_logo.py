"""Renders a minimal ink/brass monogram logo, matching booking-portal/DESIGN.md tokens.
One letter, ink ground, a thin brass frame and underline. No photography, no gradients."""
import sys
from PIL import Image, ImageDraw, ImageFont

INK = (23, 19, 15)
PAPER = (247, 245, 242)
BRASS = (176, 129, 63)

def main():
    letter, out_path = sys.argv[1], sys.argv[2]
    size = 512
    img = Image.new('RGB', (size, size), INK)
    draw = ImageDraw.Draw(img)

    border = 40
    draw.rectangle([border, border, size - border, size - border], outline=BRASS, width=2)

    font = ImageFont.truetype('C:/Windows/Fonts/georgia.ttf', 260)
    bbox = draw.textbbox((0, 0), letter, font=font)
    w, h = bbox[2] - bbox[0], bbox[3] - bbox[1]
    x = (size - w) / 2 - bbox[0]
    y = (size - h) / 2 - bbox[1] - 18
    draw.text((x, y), letter, font=font, fill=PAPER)

    line_y = y + h + 40
    draw.line([(size / 2 - 80, line_y), (size / 2 + 80, line_y)], fill=BRASS, width=3)

    img.save(out_path, 'PNG')
    print('wrote', out_path)

if __name__ == '__main__':
    main()
