"""Render only declarative plot specifications, never model-generated code."""

import io
import json
import os
import sys

os.environ["OMP_NUM_THREADS"] = "1"
os.environ["OPENBLAS_NUM_THREADS"] = "1"
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.colors import is_color_like
import numpy as np
import pandas as pd


def draw(spec):
    cfg = spec["config"]
    df = pd.DataFrame(spec["rows"])
    x, ys, group = cfg["x"], cfg["ys"], cfg.get("group")
    kind = cfg["kind"]
    colors = cfg["colors"].split()
    markers = cfg["markers"].split()
    if not colors or not all(is_color_like(c) for c in colors):
        raise ValueError("请检查颜色列表")
    if not ys or not markers:
        raise ValueError("请选择纵轴或特征列，并设置标记")

    def number(name, low, high):
        return max(low, min(float(cfg[name]), high))

    weight = "bold" if cfg["bold"] else "normal"
    plt.rcParams.update(
        {
            "font.family": [cfg["font"], "Microsoft YaHei", "DejaVu Sans"],
            "pdf.fonttype": 42,
            "ps.fonttype": 42,
            "text.usetex": False,
            "font.size": number("size", 6, 36),
            "font.weight": weight,
            "axes.labelweight": weight,
            "axes.titleweight": weight,
            "axes.linewidth": 1.5,
        }
    )
    fig, ax = plt.subplots(figsize=(number("width", 3, 16), number("height", 3, 12)))
    for col in ys:
        df[col] = pd.to_numeric(df[col], errors="raise")
    if not np.isfinite(df[ys].to_numpy()).all():
        raise ValueError("特征或指标存在空值或无穷值")
    size = number("markerSize", 1, 24)
    if kind == "tsne":
        from sklearn.manifold import TSNE

        if len(df) < 3 or len(df) > 12000:
            raise ValueError("t-SNE 支持 3 到 12000 行")
        points = TSNE(
            n_components=2,
            random_state=42,
            init="random",
            learning_rate="auto",
            perplexity=min(number("perplexity", 1, 200), len(df) - 1),
        ).fit_transform(df[ys].to_numpy())
        labels = df[group].astype(str) if group else pd.Series(["Samples"] * len(df))
        if labels.nunique() > 100:
            raise ValueError("类别过多，请检查分组列")
        for i, name in enumerate(labels.unique()):
            mask = labels == name
            ax.scatter(
                *points[mask].T,
                label=name,
                color=colors[i % len(colors)],
                s=size**2,
                alpha=0.9,
                marker=markers[i % len(markers)],
                linewidths=0.4,
                edgecolors="black"
            )
        ax.set_xticks([])
        ax.set_yticks([])
    else:
        if x in ys or group == x or group in ys:
            raise ValueError("横轴、分组、纵轴请使用不同列")
        numeric = pd.to_numeric(df[x], errors="coerce")
        if numeric.notna().all():
            df[x] = numeric
            df = df.sort_values(x)
        ticks = df[x].unique()
        categorical = kind in ("bar",) or not numeric.notna().all()
        positions = np.arange(len(ticks)) if categorical else ticks.astype(float)
        if categorical:
            if len(ticks) > 150:
                raise ValueError("分类过多，请使用数值横轴或减少分类")
            ax.set_xticks(
                positions, labels=[str(v) for v in ticks], rotation=30 if len(ticks) > 7 else 0
            )
        if group and df[group].nunique() > 60:
            raise ValueError("分组过多，请选择方法或类别列")
        groups = list(df.groupby(group, sort=False)) if group else [("", df)]
        n = len(ys) * len(groups)
        for j, (label, sub) in enumerate(groups):
            for k, col in enumerate(ys):
                i = j * len(ys) + k
                agg = sub.groupby(x)[col].agg(["mean", "std"]).reindex(ticks)
                y = agg["mean"].to_numpy()
                sd = agg["std"].fillna(0).to_numpy()
                c = colors[i % len(colors)]
                name = str(label) if group and len(ys) == 1 else (str(label) + " " + col).strip()
                if kind == "bar":
                    bar_width = 0.8 / n
                    ax.bar(
                        positions + (i - (n - 1) / 2) * bar_width,
                        y,
                        bar_width,
                        label=name,
                        color=c,
                        edgecolor="black",
                        linewidth=1.1,
                        hatch=["\\", "", "//", "++"][i % 4] if cfg["hatch"] else "",
                        yerr=sd if cfg["band"] else None,
                        capsize=4,
                    )
                elif kind == "scatter":
                    ax.scatter(
                        positions,
                        y,
                        label=name,
                        color=c,
                        marker=markers[i % len(markers)],
                        s=size**2,
                        edgecolors="black",
                        linewidths=1.05,
                    )
                    if cfg["band"]:
                        ax.errorbar(
                            positions,
                            y,
                            yerr=sd,
                            fmt="none",
                            ecolor=c,
                            elinewidth=1.2,
                            capsize=4,
                        )
                else:
                    ax.plot(
                        positions,
                        y,
                        label=name,
                        color=c,
                        marker=markers[i % len(markers)],
                        markersize=size,
                        markeredgecolor="black",
                        markeredgewidth=1.15,
                        linewidth=number("line", 0.3, 9),
                    )
                    if kind == "robust" or cfg["band"]:
                        ax.fill_between(positions, y - sd, y + sd, color=c, alpha=0.16)
                    if cfg["band"] and kind == "line":
                        ax.errorbar(
                            positions,
                            y,
                            yerr=sd,
                            fmt="none",
                            ecolor=c,
                            elinewidth=1.1,
                            capsize=3,
                        )
        if cfg["grid"]:
            ax.set_axisbelow(True)
            ax.grid(
                axis="y" if kind == "bar" else "both", linestyle="--", color="#b0b0b0", alpha=0.7
            )
    ax.set_xlabel(cfg["xlabel"] or (x if kind != "tsne" else ""))
    ax.set_ylabel(cfg["ylabel"] or (ys[0] if len(ys) == 1 and kind != "tsne" else ""))
    ax.set_title(cfg["title"])
    for tick in ax.get_xticklabels() + ax.get_yticklabels():
        tick.set_fontweight("bold" if cfg["tickBold"] else "normal")
    if cfg["legend"]:
        ax.legend(fontsize=number("size", 6, 36) * 0.8, frameon=False)
    output = io.BytesIO()
    fig.savefig(
        output,
        format=spec["format"],
        dpi=300 if spec["format"] == "png" else 150,
        bbox_inches="tight",
    )
    return output.getvalue()


if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(draw(json.load(sys.stdin)))
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
