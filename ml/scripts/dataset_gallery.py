"""Render a browsable gallery of the training dataset (images + ground-truth boxes).

    .venv\\Scripts\\python.exe ml\\scripts\\dataset_gallery.py            # 24 random test images
    .venv\\Scripts\\python.exe ml\\scripts\\dataset_gallery.py --split train --n 48
    .venv\\Scripts\\python.exe ml\\scripts\\dataset_gallery.py --open      # write + open in the browser

Writes a single self-contained HTML file (`ml/runs/dataset_gallery.html` by default) with
the images embedded as base64, YOLO ground-truth boxes drawn per class, and the dataset
composition printed above the grid. Nothing is uploaded anywhere: the file opens offline.
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import random
import sys
import webbrowser
from collections import Counter
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[2]
DS = ROOT / "ml" / "datasets" / "traffic4"
CLASSES = ["car", "motorcycle", "bus", "truck"]
COLOURS = {"car": (14, 165, 233), "motorcycle": (244, 114, 182),
           "bus": (16, 185, 129), "truck": (245, 158, 11)}
THUMB_W = 460


def font(size: int) -> ImageFont.ImageFont:
    for name in ("segoeui.ttf", "arial.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def draw(image_path: Path, label_path: Path) -> tuple[str, Counter]:
    im = Image.open(image_path).convert("RGB")
    w, h = im.size
    scale = THUMB_W / w
    im = im.resize((THUMB_W, max(1, round(h * scale))), Image.LANCZOS)
    dr = ImageDraw.Draw(im)
    f = font(13)
    seen: Counter = Counter()
    if label_path.exists():
        for line in label_path.read_text().splitlines():
            parts = line.split()
            if len(parts) < 5:
                continue
            cid, cx, cy, bw, bh = int(parts[0]), *map(float, parts[1:5])
            name = CLASSES[cid] if cid < len(CLASSES) else str(cid)
            seen[name] += 1
            x1, x2 = (cx - bw / 2) * im.width, (cx + bw / 2) * im.width
            y1, y2 = (cy - bh / 2) * im.height, (cy + bh / 2) * im.height
            colour = COLOURS.get(name, (148, 163, 184))
            dr.rectangle([x1, y1, x2, y2], outline=colour, width=2)
            tw = dr.textlength(name, font=f)
            dr.rectangle([x1, max(0, y1 - 16), x1 + tw + 6, y1], fill=colour)
            dr.text((x1 + 3, max(0, y1 - 15)), name, fill=(255, 255, 255), font=f)
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=82)
    return base64.b64encode(buf.getvalue()).decode(), seen


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--split", default="test", choices=["train", "val", "test"])
    ap.add_argument("--n", type=int, default=24, help="number of images to show")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--out", default=str(ROOT / "ml" / "runs" / "dataset_gallery.html"))
    ap.add_argument("--open", action="store_true", help="open the file in the default browser")
    args = ap.parse_args()

    images = sorted((DS / "images" / args.split).glob("*"))
    if not images:
        sys.exit(f"no images in {DS / 'images' / args.split} — run ml/scripts/build_dataset.py first")
    random.Random(args.seed).shuffle(images)
    chosen = images[: args.n]

    stats_path = DS / "dataset_stats.json"
    stats = json.loads(stats_path.read_text()) if stats_path.exists() else {}

    cards, total = [], Counter()
    for path in chosen:
        b64, seen = draw(path, DS / "labels" / args.split / (path.stem + ".txt"))
        total.update(seen)
        counts = " · ".join(f"{k} {seen[k]}" for k in CLASSES if seen[k]) or "no boxes"
        cards.append(
            f'<figure><img src="data:image/jpeg;base64,{b64}" alt="{path.name}">'
            f'<figcaption><b>{path.name}</b><br>{counts}</figcaption></figure>')

    legend = " ".join(f'<span class="chip" style="--c:{COLOURS[c]}">{c}</span>' for c in CLASSES)
    split_note = ""
    if stats:
        s = stats.get("splits", {}).get(args.split)
        if s:
            split_note = (f'<p class="muted">whole {args.split} split: {s["images"]:,} images · '
                          f'{s["total_boxes"]:,} boxes</p>')

    html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>Dataset gallery — traffic4 ({args.split})</title>
<style>
 :root {{ color-scheme: dark }}
 body {{ margin:0; padding:28px 32px 60px; background:#0b1220; color:#e2e8f0;
        font:15px/1.5 "Segoe UI",system-ui,sans-serif }}
 h1 {{ font-size:22px; margin:0 0 6px }}
 .muted {{ color:#94a3b8; font-size:13px; margin:2px 0 }}
 .chip {{ display:inline-block; margin-right:8px; padding:2px 10px; border-radius:999px;
          font-size:12px; color:#0b1220; background:var(--c); font-weight:600 }}
 .box {{ display:grid; grid-template-columns:repeat(auto-fill,minmax(300px,1fr)); gap:16px;
         margin-top:18px }}
 figure {{ margin:0; background:#111c30; border:1px solid #1e293b; border-radius:12px;
           overflow:hidden }}
 img {{ display:block; width:100%; height:auto }}
 figcaption {{ padding:8px 10px; font-size:12px; color:#94a3b8 }}
 figcaption b {{ color:#e2e8f0; font-weight:600 }}
 code {{ background:#111c30; padding:1px 6px; border-radius:6px; font-size:12px }}
</style></head><body>
 <h1>Dataset gallery — UA-DETRAC + COCO motorcycle ({args.split})</h1>
 <p class="muted">{len(chosen)} images at random (seed {args.seed}), ground-truth YOLO boxes drawn.
    Boxes are labels, not predictions. {split_note}</p>
 <p class="muted">{legend} boxes in view: {" · ".join(f"{c} {total[c]}" for c in CLASSES)}</p>
 <div class="box">{"".join(cards)}</div>
 <p class="muted">Regenerate: <code>python ml/scripts/dataset_gallery.py --split {args.split} --n {args.n}</code></p>
</body></html>"""

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8")
    shown = out.resolve()
    try:
        shown = shown.relative_to(ROOT)
    except ValueError:
        pass
    print(f"wrote {shown}  ({out.stat().st_size / 1024:.0f} KB, {len(chosen)} images)")
    if args.open:
        webbrowser.open(out.as_uri())


if __name__ == "__main__":
    main()
