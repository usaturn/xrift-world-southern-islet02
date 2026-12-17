"""scripts/assets/stats.json（build_textures.py・build_models.py が書く）から src/world/assetStats.ts を作る。

使い方（リポジトリの直下で）:
  python3 -I scripts/assets/render_stats.py --out src/world/assetStats.ts
"""

import argparse
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATS = HERE / "stats.json"
SETS = ["sand_dry", "sand_wet", "shells", "coral", "rock", "palm_bark", "wood"]
MODELS = ["rock_a", "rock_b", "rock_c", "driftwood", "conch"]


def num(v: float) -> str:
    s = f"{v:.4f}".rstrip("0")
    return s + "0" if s.endswith(".") else s


def vec(v: list[float]) -> str:
    return "[" + ", ".join(num(x) for x in v) + "]"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, type=Path)
    args = ap.parse_args()
    st = json.loads(STATS.read_text("utf-8"))
    lines = [
        "// scripts/assets/render_stats.py が scripts/assets/stats.json から生成する。手で直さない。",
        "// meanLinear: 色のテクスチャ（1k の組、無ければ 512）の画素を sRGB から線形に直した平均。lumLinear はその Rec.709 輝度",
        "// roughMean・aoMean: ARM（ambientCG は AO・粗さ・高さの ARH）の G・R の平均（0〜1）",
        "// rippleAngle: 法線の x・y の power spectrum（4〜60 周期/タイル）から求めた風紋の山の線の向き（rad、[−π/2, π/2)）。",
        "//   +u（画像の右）から +v（画像の下、getImageData の行の順で詰めた配列テクスチャの v）へ測る。",
        "//   rippleCyclesPerTile は 1 タイルあたりの風紋の数（波長 = 繰り返しの長さ / この値）",
        "// models: GLB の色テクスチャ（512、岩は緑を灰色に寄せた後）の平均。UV の島の外の余白も含む",
        "",
        "export const ASSET_STATS = {",
    ]
    for name in SETS:
        s = st[name]
        fields = [
            f"meanLinear: {vec(s['meanLinear'])}",
            f"lumLinear: {num(s['lumLinear'])}",
            f"roughMean: {num(s['roughMean'])}",
            f"aoMean: {num(s['aoMean'])}",
        ]
        if "rippleAngle" in s:
            fields += [f"rippleAngle: {num(s['rippleAngle'])}", f"rippleCyclesPerTile: {num(s['rippleCyclesPerTile'])}"]
        lines.append(f"  {name}: {{ " + ", ".join(fields) + " },")
    lines.append("  models: {")
    for name in MODELS:
        s = st["models"][name]
        lines.append(f"    {name}: {{ meanLinear: {vec(s['meanLinear'])}, lumLinear: {num(s['lumLinear'])} }},")
    lines += ["  },", "} as const", ""]
    args.out.write_text("\n".join(lines), "utf-8")


if __name__ == "__main__":
    main()
