"""Turn pocket_costume_sim output into GIFs and one contact sheet. Needs Pillow."""
import sys
from pathlib import Path
from PIL import Image, ImageDraw

source, output = Path(sys.argv[1]), Path(sys.argv[2])
output.mkdir(parents=True, exist_ok=True)
size, step = (280, 240), 280 * 240 * 3
rows = []
for path in sorted(source.glob('*.rgb')):
    data = path.read_bytes()
    frames = [Image.frombytes('RGB', size, data[i:i + step]) for i in range(0, len(data), step)]
    frames[0].save(output / f'{path.stem}.gif', save_all=True, append_images=frames[1:],
                   duration=66, loop=0)
    picks = [int(len(frames) * p) for p in (0.07, 0.11, 0.17, 0.35, 0.55, 0.8)]
    rows.append((path.stem, [frames[i] for i in picks]))
sheet = Image.new('RGB', (6 * 284, len(rows) * 260), '#333333')
draw = ImageDraw.Draw(sheet)
for y, (name, frames) in enumerate(rows):
    draw.text((6, y * 260 + 3), name, fill='white')
    for x, frame in enumerate(frames):
        sheet.paste(frame, (x * 284 + 2, y * 260 + 17))
sheet.save(output / 'costumes.png')
