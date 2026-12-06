"""
Build the YOLO training dataset for the traffic project.

Sources
-------
1. UA-DETRAC (traffic-surveillance video frames, 960x540, Beijing/Tianjin)
   Read straight out of the 9.9 GB original zip mirrored on Hugging Face
   (ShantyCam/ua-detrac) with HTTP range requests, so only the selected
   frames are downloaded.
2. COCO 2017 images that contain motorcycles (UA-DETRAC has no motorcycle
   class).  Only those images are downloaded from images.cocodataset.org.

Final classes (shared by both sources)
    0 car         <- DETRAC car, DETRAC van, COCO car
    1 motorcycle  <- COCO motorcycle
    2 bus         <- DETRAC bus, COCO bus
    3 truck       <- DETRAC others (trucks etc.), COCO truck

Splits are made *by sequence* for DETRAC (no camera clip appears in two
splits), so test numbers are not inflated by near-duplicate frames.

Usage
    python ml/scripts/build_dataset.py            # everything (resumable)
    python ml/scripts/build_dataset.py --stage detrac
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import pickle
import random
import re
import struct
import sys
import threading
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zlib
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from remote_zip import HTTPRangeFile, resolve  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]           # ml/
DS = ROOT / "datasets"
CACHE = DS / "cache"
RAW = DS / "raw"
OUT = DS / "traffic4"                                 # final YOLO dataset

DETRAC_URL = "https://huggingface.co/datasets/ShantyCam/ua-detrac/resolve/main/ua-detrac-orig.zip"
COCO_ANN_URL = "http://images.cocodataset.org/annotations/annotations_trainval2017.zip"
COCO_IMG_URL = "http://images.cocodataset.org/{split}/{file}"

CLASSES = ["car", "motorcycle", "bus", "truck"]
DETRAC_MAP = {"car": 0, "van": 0, "bus": 2, "others": 3}
COCO_MAP = {3: 0, 4: 1, 6: 2, 8: 3}                   # COCO category_id -> ours

UA = {"User-Agent": "traffic-ai-dataset-builder/1.0"}
LOCK = threading.RLock()


def log(*a):
    msg = time.strftime("[%H:%M:%S] ") + " ".join(str(x) for x in a)
    print(msg, flush=True)
    with LOCK, open(DS / "build_log.txt", "a", encoding="utf-8") as f:
        f.write(msg + "\n")


# --------------------------------------------------------------------------
# Remote zip member access
# --------------------------------------------------------------------------
class RemoteZip:
    def __init__(self, url: str, index_cache: Path):
        self.src_url = url
        self.url = resolve(url)
        self.url_time = time.time()
        if index_cache.exists():
            self.index = pickle.load(open(index_cache, "rb"))
        else:
            import zipfile
            z = zipfile.ZipFile(HTTPRangeFile(self.url))
            self.index = {i.filename: (i.header_offset, i.compress_size, i.file_size, i.compress_type)
                          for i in z.infolist()}
            index_cache.parent.mkdir(parents=True, exist_ok=True)
            pickle.dump(self.index, open(index_cache, "wb"))

    def _url(self):
        # signed CDN urls expire; refresh every 30 minutes
        if time.time() - self.url_time > 1800:
            with LOCK:
                if time.time() - self.url_time > 1800:
                    self.url = resolve(self.src_url)
                    self.url_time = time.time()
        return self.url

    def _get(self, start: int, end: int) -> bytes:
        for attempt in range(8):
            try:
                req = urllib.request.Request(self._url(), headers={**UA, "Range": f"bytes={start}-{end}"})
                with urllib.request.urlopen(req, timeout=30) as r:
                    data = r.read()
                if len(data) != end - start + 1:
                    raise IOError(f"short read {len(data)} != {end - start + 1}")
                return data
            except urllib.error.HTTPError as e:
                if e.code in (401, 403):
                    with LOCK:
                        self.url = resolve(self.src_url)
                        self.url_time = time.time()
                if attempt == 7:
                    raise
            except Exception:
                if attempt == 7:
                    raise
            time.sleep(1.5 * (attempt + 1))
        raise RuntimeError("unreachable")

    def read(self, name: str) -> bytes:
        off, csize, usize, ctype = self.index[name]
        pad = 30 + len(name.encode()) + 512
        blob = self._get(off, off + pad + csize - 1)
        sig, = struct.unpack("<I", blob[:4])
        assert sig == 0x04034B50, f"bad local header for {name}"
        nlen, xlen = struct.unpack("<HH", blob[26:30])
        start = 30 + nlen + xlen
        if start + csize > len(blob):
            blob = self._get(off, off + start + csize - 1)
        data = blob[start:start + csize]
        if ctype == 0:
            return data
        if ctype == 8:
            return zlib.decompressobj(-15).decompress(data)
        raise ValueError(f"unsupported compression {ctype}")

    def read_parallel_member(self, name: str, parts: int = 8) -> bytes:
        """Large member (e.g. 150 MB json): fetch byte ranges in parallel."""
        off, csize, usize, ctype = self.index[name]
        head = self._get(off, off + 30 + len(name.encode()) + 512)
        nlen, xlen = struct.unpack("<HH", head[26:30])
        start = off + 30 + nlen + xlen
        step = max(1 << 20, csize // (parts * 4) + 1)
        ranges = [(s, min(s + step, start + csize) - 1) for s in range(start, start + csize, step)]
        out = [None] * len(ranges)
        done = [0]

        def job(i):
            out[i] = self._get(*ranges[i])
            with LOCK:
                done[0] += 1
                if done[0] % 10 == 0 or done[0] == len(ranges):
                    log(f"  {name}: {done[0]}/{len(ranges)} chunks")

        with cf.ThreadPoolExecutor(parts) as ex:
            list(ex.map(job, range(len(ranges))))
        data = b"".join(out)
        return zlib.decompressobj(-15).decompress(data) if ctype == 8 else data


# --------------------------------------------------------------------------
# UA-DETRAC
# --------------------------------------------------------------------------
def parse_detrac_xml(path: Path) -> dict:
    root = ET.parse(path).getroot()
    seq = root.attrib["name"]
    attr = root.find("sequence_attribute")
    weather = attr.attrib.get("sence_weather", "unknown") if attr is not None else "unknown"
    ignored = []
    ig = root.find("ignored_region")
    if ig is not None:
        for b in ig.findall("box"):
            ignored.append(tuple(float(b.attrib[k]) for k in ("left", "top", "width", "height")))
    frames = {}
    for fr in root.findall("frame"):
        num = int(fr.attrib["num"])
        tl = []
        for t in fr.iter("target"):
            b = t.find("box").attrib
            a = t.find("attribute").attrib
            tl.append({
                "id": int(t.attrib["id"]),
                "box": (float(b["left"]), float(b["top"]), float(b["width"]), float(b["height"])),
                "type": a.get("vehicle_type", "car"),
                "trunc": float(a.get("truncation_ratio", 0)),
            })
        frames[num] = tl
    return {"seq": seq, "weather": weather, "ignored": ignored, "frames": frames}


def detrac_plan(meta: dict[str, dict], train_seqs, test_seqs, train_step, eval_step, video_seqs):
    """Return {split: [(seq, frame_num)]} and the list of full video sequences."""
    rng = random.Random(42)
    # val/test: split the 40 official test sequences by sequence, stratified on weather
    by_w = defaultdict(list)
    for s in sorted(test_seqs):
        by_w[meta[s]["weather"]].append(s)
    val_seqs, tst_seqs = [], []
    for w, seqs in sorted(by_w.items()):
        rng.shuffle(seqs)
        for i, s in enumerate(seqs):
            (val_seqs if i % 2 == 0 else tst_seqs).append(s)
    # demo videos must come from the held-out *test* split
    for v in video_seqs:
        if v in val_seqs:
            val_seqs.remove(v)
            tst_seqs.append(v)
    plan = {"train": [], "val": [], "test": []}
    for s in sorted(train_seqs):
        nums = sorted(meta[s]["frames"])
        plan["train"] += [(s, n) for n in nums[::train_step]]
    for split, seqs in (("val", val_seqs), ("test", tst_seqs)):
        for s in sorted(seqs):
            nums = sorted(meta[s]["frames"])
            plan[split] += [(s, n) for n in nums[eval_step // 2::eval_step]]
    return plan, sorted(val_seqs), sorted(tst_seqs)


def stage_detrac(args):
    rz = RemoteZip(DETRAC_URL, CACHE / "detrac_zip_index.pkl")
    names = list(rz.index)
    xmls = [n for n in names if n.endswith(".xml") and "Annotations-XML" in n]
    ann_dir = RAW / "detrac" / "annotations"
    ann_dir.mkdir(parents=True, exist_ok=True)

    def get_xml(n):
        p = ann_dir / Path(n).name
        if not p.exists():
            p.write_bytes(rz.read(n))
        return p

    log(f"DETRAC: fetching {len(xmls)} annotation XMLs")
    with cf.ThreadPoolExecutor(16) as ex:
        list(ex.map(get_xml, xmls))
    train_seqs = sorted(Path(n).stem for n in xmls if "Train-Annotations" in n)
    test_seqs = sorted(Path(n).stem for n in xmls if "Test-Annotations" in n)
    meta = {}
    for p in sorted(ann_dir.glob("*.xml")):
        m = parse_detrac_xml(p)
        meta[m["seq"]] = m
    pickle.dump(meta, open(CACHE / "detrac_meta.pkl", "wb"))
    log(f"DETRAC: {len(train_seqs)} train seqs, {len(test_seqs)} test seqs, weather:",
        dict(Counter(meta[s]["weather"] for s in meta)))

    # pick demo video sequences from test set (one daytime, one night/rainy) if not given
    video_seqs = args.video_seqs.split(",") if args.video_seqs else []
    if not video_seqs:
        cand = sorted(test_seqs, key=lambda s: abs(len(meta[s]["frames"]) - 750))
        day = next(s for s in cand if meta[s]["weather"] in ("sunny", "cloudy"))
        night = next((s for s in cand if meta[s]["weather"] in ("night", "rainy")), None)
        video_seqs = [day] + ([night] if night else [])
    log("DETRAC: demo video sequences:", video_seqs,
        [(meta[s]["weather"], len(meta[s]["frames"])) for s in video_seqs])

    plan, val_seqs, tst_seqs = detrac_plan(meta, train_seqs, test_seqs, args.train_step, args.eval_step, video_seqs)
    json.dump({"train_seqs": train_seqs, "val_seqs": val_seqs, "test_seqs": tst_seqs, "video_seqs": video_seqs},
              open(CACHE / "detrac_split.json", "w"), indent=1)
    need = set()
    for split in plan:
        need |= set(plan[split])
    # full sequences for demo videos (all image files in the zip, not only annotated frames)
    video_members = [n for n in names if n.endswith(".jpg") and n.split("/")[2] in video_seqs]
    img_dir = RAW / "detrac" / "images"

    def member(seq, num):
        return f"DETRAC-Images/DETRAC-Images/{seq}/img{num:05d}.jpg"

    todo = [member(s, n) for s, n in sorted(need)] + sorted(video_members)
    todo = list(dict.fromkeys(todo))
    todo = [m for m in todo if m in rz.index and not (img_dir / m.split("/")[2] / Path(m).name).exists()]
    log(f"DETRAC: plan train={len(plan['train'])} val={len(plan['val'])} test={len(plan['test'])} "
        f"video_frames={len(video_members)}; to download now: {len(todo)}")

    done = [0]
    t0 = time.time()

    def fetch(m):
        p = img_dir / m.split("/")[2] / Path(m).name
        p.parent.mkdir(parents=True, exist_ok=True)
        data = rz.read(m)
        tmp = p.with_suffix(".part")
        tmp.write_bytes(data)
        os.replace(tmp, p)
        with LOCK:
            done[0] += 1
            if done[0] % 200 == 0 or done[0] == len(todo):
                el = time.time() - t0
                log(f"  DETRAC images {done[0]}/{len(todo)}  {done[0] / el:.1f} img/s  "
                    f"eta {(len(todo) - done[0]) / max(done[0] / el, 1e-6) / 60:.1f} min")

    with cf.ThreadPoolExecutor(args.threads) as ex:
        futs = [ex.submit(fetch, m) for m in todo]
        for f in cf.as_completed(futs):
            f.result()
    pickle.dump(plan, open(CACHE / "detrac_plan.pkl", "wb"))
    log("DETRAC: download complete")


def convert_detrac():
    import cv2
    import numpy as np
    meta = pickle.load(open(CACHE / "detrac_meta.pkl", "rb"))
    plan = pickle.load(open(CACHE / "detrac_plan.pkl", "rb"))
    img_dir = RAW / "detrac" / "images"
    stats = Counter()
    for split, items in plan.items():
        (OUT / "images" / split).mkdir(parents=True, exist_ok=True)
        (OUT / "labels" / split).mkdir(parents=True, exist_ok=True)
        for seq, num in items:
            src = img_dir / seq / f"img{num:05d}.jpg"
            if not src.exists():
                stats["missing"] += 1
                continue
            stem = f"detrac_{seq}_{num:05d}"
            dst_img = OUT / "images" / split / f"{stem}.jpg"
            dst_lbl = OUT / "labels" / split / f"{stem}.txt"
            m = meta[seq]
            img = cv2.imread(str(src))
            h, w = img.shape[:2]
            # mask ignored regions (vehicles there are not annotated)
            for (l, t, bw, bh) in m["ignored"]:
                x1, y1 = max(0, int(l)), max(0, int(t))
                x2, y2 = min(w, int(l + bw + 0.5)), min(h, int(t + bh + 0.5))
                img[y1:y2, x1:x2] = 114
            lines = []
            for tg in m["frames"].get(num, []):
                l, t, bw, bh = tg["box"]
                x1, y1, x2, y2 = max(0, l), max(0, t), min(w, l + bw), min(h, t + bh)
                if x2 - x1 < 4 or y2 - y1 < 4:
                    continue
                c = DETRAC_MAP.get(tg["type"], 3)
                lines.append(f"{c} {(x1 + x2) / 2 / w:.6f} {(y1 + y2) / 2 / h:.6f} {(x2 - x1) / w:.6f} {(y2 - y1) / h:.6f}")
                stats[f"{split}_{CLASSES[c]}"] += 1
            cv2.imwrite(str(dst_img), img, [cv2.IMWRITE_JPEG_QUALITY, 92])
            dst_lbl.write_text("\n".join(lines) + ("\n" if lines else ""))
            stats[f"{split}_images"] += 1
    log("DETRAC converted:", dict(stats))
    return stats


def make_videos():
    """Stitch the held-out demo sequences into mp4 test videos (25 fps, like the source)."""
    import cv2
    split = json.load(open(CACHE / "detrac_split.json"))
    meta = pickle.load(open(CACHE / "detrac_meta.pkl", "rb"))
    vid_dir = ROOT.parent / "sample_data" / "videos"
    vid_dir.mkdir(parents=True, exist_ok=True)
    gt = {}
    for seq in split["video_seqs"]:
        frames = sorted((RAW / "detrac" / "images" / seq).glob("img*.jpg"))
        if not frames:
            continue
        first = cv2.imread(str(frames[0]))
        h, w = first.shape[:2]
        out = vid_dir / f"detrac_{seq}_{meta[seq]['weather']}.mp4"
        tmp = out.with_suffix(".tmp.mp4")
        vw = cv2.VideoWriter(str(tmp), cv2.VideoWriter_fourcc(*"mp4v"), 25, (w, h))
        for f in frames:
            vw.write(cv2.imread(str(f)))
        vw.release()
        try:
            import imageio_ffmpeg
            import subprocess
            ff = imageio_ffmpeg.get_ffmpeg_exe()
            subprocess.run([ff, "-y", "-loglevel", "error", "-i", str(tmp), "-c:v", "libx264", "-pix_fmt", "yuv420p",
                            "-crf", "23", "-movflags", "+faststart", str(out)], check=True)
            tmp.unlink()
        except Exception as e:  # keep mp4v file if ffmpeg missing
            log("ffmpeg transcode failed, keeping mp4v:", e)
            os.replace(tmp, out)
        ids = set()
        per_type = defaultdict(set)
        for num, tl in meta[seq]["frames"].items():
            for t in tl:
                ids.add(t["id"])
                per_type[CLASSES[DETRAC_MAP.get(t["type"], 3)]].add(t["id"])
        gt[out.name] = {"sequence": seq, "weather": meta[seq]["weather"], "frames": len(frames), "fps": 25,
                        "duration_s": round(len(frames) / 25, 2), "gt_unique_vehicles": len(ids),
                        "gt_unique_by_class": {k: len(v) for k, v in per_type.items()},
                        "ignored_regions": meta[seq]["ignored"], "width": w, "height": h}
        log(f"video {out.name}: {len(frames)} frames, GT unique vehicles {len(ids)}")
    json.dump(gt, open(vid_dir / "ground_truth.json", "w"), indent=2)


# --------------------------------------------------------------------------
# COCO motorcycles
# --------------------------------------------------------------------------
def stage_coco(args):
    rz = RemoteZip(COCO_ANN_URL, CACHE / "coco_ann_index.pkl")
    ann = {}
    for split in ("val2017", "train2017"):
        p = CACHE / f"instances_{split}_vehicles.json"
        if not p.exists():
            log(f"COCO: downloading instances_{split}.json")
            raw = rz.read_parallel_member(f"annotations/instances_{split}.json", parts=12)
            d = json.loads(raw)
            keep_imgs = {}
            per_img = defaultdict(list)
            for a in d["annotations"]:
                if a["category_id"] in COCO_MAP:
                    per_img[a["image_id"]].append({"cat": a["category_id"], "bbox": a["bbox"],
                                                   "crowd": a.get("iscrowd", 0), "area": a["area"]})
            for im in d["images"]:
                if im["id"] in per_img:
                    keep_imgs[im["id"]] = {"file": im["file_name"], "w": im["width"], "h": im["height"],
                                           "anns": per_img[im["id"]]}
            json.dump(keep_imgs, open(p, "w"))
            del d, raw
        ann[split] = json.load(open(p))

    def good_moto(info):
        if any(a["crowd"] for a in info["anns"]):
            return False
        motos = [a for a in info["anns"] if a["cat"] == 4]
        return any(a["bbox"][2] * a["bbox"][3] >= 0.002 * info["w"] * info["h"] for a in motos)

    rng = random.Random(7)
    tr = sorted(k for k, v in ann["train2017"].items() if good_moto(v))
    va = sorted(k for k, v in ann["val2017"].items() if good_moto(v))
    rng.shuffle(tr)
    rng.shuffle(va)
    sel = {"train": [("train2017", k) for k in tr[:args.coco_train]],
           "val": [("val2017", k) for k in va[: len(va) // 2]],
           "test": [("val2017", k) for k in va[len(va) // 2:]]}
    log(f"COCO: motorcycle images available train={len(tr)} val={len(va)}; "
        f"using train={len(sel['train'])} val={len(sel['val'])} test={len(sel['test'])}")
    img_dir = RAW / "coco"
    todo = []
    for split, items in sel.items():
        for cs, k in items:
            p = img_dir / cs / ann[cs][k]["file"]
            if not p.exists():
                todo.append((cs, k, p))
    done = [0]
    t0 = time.time()

    def fetch(item):
        cs, k, p = item
        p.parent.mkdir(parents=True, exist_ok=True)
        url = COCO_IMG_URL.format(split=cs, file=ann[cs][k]["file"])
        for attempt in range(6):
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r:
                    data = r.read()
                tmp = p.with_suffix(".part")
                tmp.write_bytes(data)
                os.replace(tmp, p)
                break
            except Exception:
                if attempt == 5:
                    raise
                time.sleep(2 * (attempt + 1))
        with LOCK:
            done[0] += 1
            if done[0] % 100 == 0 or done[0] == len(todo):
                el = time.time() - t0
                log(f"  COCO images {done[0]}/{len(todo)} {done[0] / el:.1f} img/s")

    with cf.ThreadPoolExecutor(args.threads) as ex:
        list(ex.map(fetch, todo))
    # convert
    stats = Counter()
    for split, items in sel.items():
        (OUT / "images" / split).mkdir(parents=True, exist_ok=True)
        (OUT / "labels" / split).mkdir(parents=True, exist_ok=True)
        for cs, k in items:
            info = ann[cs][k]
            src = img_dir / cs / info["file"]
            stem = f"coco_{Path(info['file']).stem}"
            lines = []
            for a in info["anns"]:
                if a["crowd"]:
                    continue
                x, y, bw, bh = a["bbox"]
                if bw < 2 or bh < 2:
                    continue
                c = COCO_MAP[a["cat"]]
                lines.append(f"{c} {(x + bw / 2) / info['w']:.6f} {(y + bh / 2) / info['h']:.6f} "
                             f"{bw / info['w']:.6f} {bh / info['h']:.6f}")
                stats[f"{split}_{CLASSES[c]}"] += 1
            dst = OUT / "images" / split / f"{stem}.jpg"
            if not dst.exists():
                dst.write_bytes(src.read_bytes())
            (OUT / "labels" / split / f"{stem}.txt").write_text("\n".join(lines) + "\n")
            stats[f"{split}_images"] += 1
    log("COCO converted:", dict(stats))
    return stats


def write_yaml_and_stats():
    stats = {"classes": CLASSES, "splits": {}}
    for split in ("train", "val", "test"):
        lbls = list((OUT / "labels" / split).glob("*.txt"))
        c = Counter()
        src = Counter()
        for p in lbls:
            src["detrac" if p.name.startswith("detrac") else "coco"] += 1
            for line in p.read_text().splitlines():
                if line.strip():
                    c[CLASSES[int(line.split()[0])]] += 1
        stats["splits"][split] = {"images": len(lbls), "by_source": dict(src), "boxes": dict(c),
                                  "total_boxes": sum(c.values())}
    split_info = json.load(open(CACHE / "detrac_split.json")) if (CACHE / "detrac_split.json").exists() else {}
    stats["detrac_sequences"] = split_info
    (OUT / "dataset_stats.json").write_text(json.dumps(stats, indent=2))
    yaml = (f"# Traffic vehicle dataset: UA-DETRAC (sequence-split) + COCO-2017 motorcycle subset\n"
            f"path: {OUT.as_posix()}\ntrain: images/train\nval: images/val\ntest: images/test\n"
            f"nc: {len(CLASSES)}\nnames:\n" + "".join(f"  {i}: {n}\n" for i, n in enumerate(CLASSES)))
    (OUT / "data.yaml").write_text(yaml)
    log("dataset stats:", json.dumps(stats["splits"]))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--stage", default="all", choices=["all", "detrac", "coco", "convert", "videos", "yaml"])
    ap.add_argument("--train-step", type=int, default=14, help="keep every Nth annotated frame of train seqs")
    ap.add_argument("--eval-step", type=int, default=25, help="every Nth frame for val/test seqs")
    ap.add_argument("--coco-train", type=int, default=1800, help="max COCO motorcycle images for train")
    ap.add_argument("--video-seqs", default="", help="comma list of DETRAC test seqs to export as videos")
    ap.add_argument("--threads", type=int, default=32)
    args = ap.parse_args()
    DS.mkdir(parents=True, exist_ok=True)
    CACHE.mkdir(parents=True, exist_ok=True)
    if args.stage in ("all", "detrac"):
        stage_detrac(args)
    if args.stage in ("all", "convert", "detrac"):
        convert_detrac()
    if args.stage in ("all", "videos", "detrac"):
        make_videos()
    if args.stage in ("all", "coco"):
        stage_coco(args)
    if args.stage in ("all", "yaml", "coco", "convert", "detrac"):
        write_yaml_and_stats()


if __name__ == "__main__":
    main()
