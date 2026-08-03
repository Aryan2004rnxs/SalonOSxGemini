"""Builds a labeled contact sheet (thumbnail grid with filenames burned in) so image
identity can be verified visually in one pass instead of trusted from memory."""
import sys
import os
from PIL import Image, ImageDraw, ImageFont

def main():
    dirs = sys.argv[1:-1]
    out_path = sys.argv[-1]

    files = []
    for d in dirs:
        for name in sorted(os.listdir(d)):
            if name.lower().endswith('.jpg'):
                full = os.path.join(d, name)
                if os.path.getsize(full) > 5000:  # skip dead/404 stubs
                    files.append((os.path.basename(d) + '/' + name, full))

    cols = 4
    thumb_w, thumb_h = 320, 240
    label_h = 24
    rows = (len(files) + cols - 1) // cols

    sheet = Image.new('RGB', (cols * thumb_w, rows * (thumb_h + label_h)), (255, 255, 255))
    draw = ImageDraw.Draw(sheet)
    font = ImageFont.truetype('C:/Windows/Fonts/consola.ttf', 16)

    for i, (label, path) in enumerate(files):
        img = Image.open(path).convert('RGB')
        img.thumbnail((thumb_w, thumb_h))
        x = (i % cols) * thumb_w
        y = (i // cols) * (thumb_h + label_h)
        paste_x = x + (thumb_w - img.width) // 2
        paste_y = y + (thumb_h - img.height) // 2
        sheet.paste(img, (paste_x, paste_y))
        draw.rectangle([x, y + thumb_h, x + thumb_w, y + thumb_h + label_h], fill=(20, 20, 20))
        draw.text((x + 4, y + thumb_h + 4), label, font=font, fill=(255, 255, 255))

    sheet.save(out_path, 'PNG')
    print('wrote', out_path, 'with', len(files), 'images')

if __name__ == '__main__':
    main()
