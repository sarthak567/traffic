"""Regenerate the charts embedded in README.md from the measured benchmark data.

    .venv\\Scripts\\python.exe scripts\\make_docs_charts.py

Reads `docs/benchmarks.json` and `models/model_card.json` (both produced by the
measurement scripts) and writes `docs/images/model_comparison.png` and
`docs/images/controller_comparison.png`. It never measures anything itself, so
the charts cannot drift from the benchmark tables: re-run `benchmarks.py` /
`evaluate.py` first, then this script.
"""
from __future__ import annotations

import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.patches import Patch  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "docs" / "images"

BG = "#ffffff"
FG = "#0f172a"
MUTED = "#64748b"
GRID = "#e2e8f0"
ACCENT = "#0ea5e9"
NEUTRAL = "#94a3b8"
GOOD = "#10b981"


def style(ax) -> None:
    ax.set_facecolor(BG)
    ax.grid(axis="y", color=GRID, linewidth=0.8, zorder=0)
    ax.set_axisbelow(True)
    for side in ("top", "right"):
        ax.spines[side].set_visible(False)
    for side in ("left", "bottom"):
        ax.spines[side].set_color(GRID)
    ax.tick_params(colors=MUTED, labelsize=9)
    ax.yaxis.label.set_color(MUTED)
    ax.xaxis.label.set_color(MUTED)


def bars(ax, groups, series, fmt="{:.3f}", gap_label=0.02) -> None:
    """series: list of (label, values, colour)."""
    n = len(series)
    width = 0.78 / n
    for i, (_, values, colour) in enumerate(series):
        offset = (i - (n - 1) / 2) * width
        xs = [g + offset for g in range(len(groups))]
        rect = ax.bar(xs, values, width * 0.92, color=colour, zorder=3,
                      label=series[i][0], edgecolor="none")
        for r, v in zip(rect, values):
            ax.text(r.get_x() + r.get_width() / 2, r.get_height() + gap_label, fmt.format(v),
                    ha="center", va="bottom", fontsize=8.5, color=FG, zorder=4)


def model_chart(card: dict) -> Path:
    test = card["metrics"]["test"]
    base = card["baseline_coco_yolov8n"]["test"]
    base_by_class = {c["class"]: c["map50"] for c in base["per_class"]}
    classes = [c["class"] for c in test["per_class"]]

    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11.2, 4.3), dpi=170,
                                   gridspec_kw={"width_ratios": [1.15, 1]})
    fig.patch.set_facecolor(BG)

    bars(ax1, classes,
         [("fine-tuned YOLOv8n", [c["map50"] for c in test["per_class"]], ACCENT),
          ("COCO YOLOv8n (baseline)", [base_by_class.get(c, 0) for c in classes], NEUTRAL)])
    overall = [test["overall"]["map50"], base["overall"]["map50"]]
    xs = [len(classes) + 0.6]
    w = 0.38
    for i, (label, values, colour) in enumerate(
            [("fine-tuned", overall[:1], ACCENT), ("baseline", overall[1:], NEUTRAL)]):
        ax1.bar([xs[0] + (i - 0.5) * w], values, w * 0.92, color=colour, zorder=3)
        ax1.text(xs[0] + (i - 0.5) * w, values[0] + 0.02, f"{values[0]:.3f}",
                 ha="center", va="bottom", fontsize=8.5, color=FG, zorder=4)
    ax1.set_xticks(list(range(len(classes))) + xs)
    ax1.set_xticklabels(classes + ["overall"], fontsize=9.5, color=FG)
    ax1.set_ylim(0, 1.0)
    ax1.set_ylabel("mAP@0.5 (held-out test split, n=1,156 images)", fontsize=9)
    ax1.set_title("Detection quality per class", fontsize=11, color=FG, loc="left", pad=10)
    ax1.legend(frameon=False, fontsize=8.5, loc="upper right", labelcolor=FG)
    style(ax1)

    counting = [c for c in card.get("counting_benchmark", []) if "fine-tuned" in c["model"]]
    names = [c["video"].replace("detrac_", "").replace(".mp4", "").replace("_", " ") for c in counting]
    gt = [c["gt_unique_vehicles"] for c in counting]
    moving = [c["pred_unique_moving"] for c in counting]
    bars(ax2, names,
         [("ground truth", gt, NEUTRAL), ("counted (moving tracks)", moving, GOOD)],
         fmt="{:.0f}", gap_label=max(gt) * 0.01)
    ax2.set_xticks(range(len(names)))
    ax2.set_xticklabels(names, fontsize=9.5, color=FG)
    ax2.set_ylabel("unique vehicles in the clip", fontsize=9)
    ax2.set_title("Vehicle counting vs ground truth", fontsize=11, color=FG, loc="left", pad=10)
    ax2.legend(frameon=False, fontsize=8.5, loc="upper right", labelcolor=FG)
    ax2.set_ylim(0, max(max(gt), max(moving)) * 1.18 if gt else 1)
    style(ax2)

    fig.tight_layout()
    path = OUT / "model_comparison.png"
    fig.savefig(path, facecolor=BG)
    plt.close(fig)
    return path


def controller_chart(bench: dict) -> Path:
    sources = bench["controller"]["sources"]
    names = [s["scenario"].replace("_", " ") for s in sources]
    adaptive = [s["adaptive"]["avg_wait_s"] for s in sources]
    fixed = [s["fixed_time"]["avg_wait_s"] for s in sources]

    fig, ax = plt.subplots(figsize=(9.4, 4.1), dpi=170)
    fig.patch.set_facecolor(BG)
    bars(ax, names, [("adaptive (this project)", adaptive, ACCENT),
                     ("fixed-time plan", fixed, NEUTRAL)], fmt="{:.1f}", gap_label=1.6)
    for i, s in enumerate(sources):
        pct = s["improvement_pct"]["avg_wait_pct"]
        ax.annotate(f"−{pct:.1f} %", xy=(i, max(adaptive[i], fixed[i]) + 9),
                    ha="center", fontsize=9.5, color=GOOD, fontweight="bold")
    ax.set_xticks(range(len(names)))
    ax.set_xticklabels(names, fontsize=9.5, color=FG)
    ax.set_ylabel("average vehicle wait (s)", fontsize=9)
    ax.set_ylim(0, max(max(adaptive), max(fixed)) * 1.28)
    ax.set_title("Adaptive vs fixed-time control on the same demand",
                 fontsize=11, color=FG, loc="left", pad=10)
    ax.legend(frameon=False, fontsize=8.5, loc="upper left", labelcolor=FG,
              handles=[Patch(color=ACCENT, label="adaptive (this project)"),
                       Patch(color=NEUTRAL, label="fixed-time plan")])
    ax.tick_params(axis="x", labelsize=9.5)
    for label in ax.get_xticklabels():
        label.set_color(FG)
    style(ax)
    fig.tight_layout()
    path = OUT / "controller_comparison.png"
    fig.savefig(path, facecolor=BG)
    plt.close(fig)
    return path


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    card = json.loads((ROOT / "models" / "model_card.json").read_text())
    bench = json.loads((ROOT / "docs" / "benchmarks.json").read_text())
    for path in (model_chart(card), controller_chart(bench)):
        print(f"wrote {path.relative_to(ROOT)}  {path.stat().st_size / 1024:.0f} KB")


if __name__ == "__main__":
    main()
