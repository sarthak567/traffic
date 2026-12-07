"""Delete every stored row and file so the app starts from a truly empty database.

    .venv\\Scripts\\python.exe scripts\\reset_data.py --yes

It removes the SQLite database (`data/traffic.db*`), the work folder and everything under
`storage/` (uploaded videos, annotated videos, thumbnails, CSVs, scenario files). Nothing is
generated or re-seeded — after this the dashboard shows zeros until you upload a video or a
scenario file yourself, which is the state you want before a demonstration.

Stop the backend first: on Windows an open database keeps the file locked and the script
reports which file is still in use instead of deleting half of the state.
"""
from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA_DIR = ROOT / "data"
STORAGE_DIR = ROOT / "storage"


def describe(path: Path) -> list[Path]:
    if path.is_dir():
        return sorted(p for p in path.rglob("*") if p.is_file())
    return [path] if path.exists() else []


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--yes", action="store_true", help="do not ask for confirmation")
    ap.add_argument("--keep-videos", action="store_true",
                    help="keep storage/videos (the uploaded originals) and delete only the rest")
    args = ap.parse_args()

    targets: list[Path] = [*DATA_DIR.glob("traffic.db*"), *DATA_DIR.glob("work")]
    targets += [p for p in STORAGE_DIR.iterdir()] if STORAGE_DIR.is_dir() else []
    if args.keep_videos:
        targets = [p for p in targets if p.name != "videos"]

    files = [f for t in targets for f in describe(t)]
    total_mb = sum(f.stat().st_size for f in files) / (1024 * 1024) if files else 0.0
    print(f"repository : {ROOT}")
    print(f"will delete: {len(files)} files ({total_mb:.1f} MB)")
    for t in targets:
        print(f"  - {t.relative_to(ROOT) if t.is_relative_to(ROOT) else t}")
    if not files and not targets:
        print("nothing to delete — the database is already empty")
        return
    if not args.yes:
        answer = input("Type 'delete' to continue: ").strip().lower()
        if answer != "delete":
            print("aborted; nothing was touched")
            return

    failed: list[str] = []
    for t in targets:
        try:
            if t.is_dir():
                shutil.rmtree(t)
            elif t.exists():
                t.unlink()
        except OSError as exc:
            failed.append(f"{t.name}: {exc.strerror or exc}")
    if failed:
        print("\nnot deleted (close the backend and retry):")
        for line in failed:
            print(f"  - {line}")
        sys.exit(1)
    print("\ndone: database and storage are empty; upload a video or a scenario to start again")


if __name__ == "__main__":
    main()
