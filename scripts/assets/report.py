"""manifest.json から ASSETS.md を作り、public/ の大きさを数える。

使い方（リポジトリの直下で）:
  python3 -I scripts/assets/report.py --public public --out ASSETS.md
--check を付けると、manifest.json の outputs と public/ の tex・models・audio のファイルが、名前・バイト数・SHA-256 で
一致することだけを確かめる（ASSETS.md は書かない）。
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
CATALOG = HERE / "catalog.json"
MANIFEST = HERE / "manifest.json"
KIND = {
    "texture/color": "テクスチャ（色）",
    "texture/normal": "テクスチャ（法線、OpenGL）",
    "texture/data": "テクスチャ（ARM / ARH）",
    "model": "モデル（GLB）",
    "audio": "音（MP3）",
}
OWNED = ("tex", "models", "audio")


def owned_files(public: Path) -> list[Path]:
    return sorted(p for d in OWNED for p in (public / d).rglob("*") if p.is_file())


def originals(src: dict, out: dict) -> str:
    names = out["from"]
    rows = []
    for f in src["files"]:
        n = f["name"]
        base = n.split("/")[-1]
        if not any(base == x or (x.endswith("*_1k.jpg") and base.endswith("_1k.jpg")) or n == x for x in names):
            continue
        res = f"{f['resolution'][0]}×{f['resolution'][1]}、" if f.get("resolution") else ""
        rows.append(f"`{n}`（{res}{f['bytes']:,} B、SHA-256 `{f['sha256']}`）")
    if "archive" in src:
        a = src["archive"]
        rows.append(f"いずれも `{a['name']}`（{a['bytes']:,} B、SHA-256 `{a['sha256']}`）から取り出した")
    return "<br>".join(rows)


def tier_sets(catalog: dict) -> dict[str, list[str]]:
    """設計（Spec §4.2・§8）どおりに各ティアが読むファイル。"""
    high, low = [], []
    for name, t in catalog["textures"].items():
        d = t["data"]["suffix"]
        if t["array"]:
            high += [f"tex/1k/{name}_color.jpg", f"tex/1k/{name}_normal.jpg", f"tex/512/{name}_{d}.jpg"]
            low += [f"tex/512/{name}_color.jpg", f"tex/512/{name}_normal.jpg", f"tex/256/{name}_{d}.jpg"]
        else:
            ht = "1k" if "1k" in t["tiers"] else "512"
            high += [f"tex/{ht}/{name}_{k}.jpg" for k in ("color", "normal", d)]
            low += [f"tex/512/{name}_{k}.jpg" for k in ("color", "normal", d)]
    common = [f"models/{n}.glb" for n in catalog["models"]] + [f"audio/{n}.mp3" for n in catalog["audio"]]
    return {"high": high + common, "low": low + common}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--public", required=True, type=Path)
    ap.add_argument("--out", type=Path)
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    catalog = json.loads(CATALOG.read_text("utf-8"))
    manifest = json.loads(MANIFEST.read_text("utf-8"))
    outputs = manifest["outputs"]
    pub = args.public
    files = owned_files(pub)
    problems = []
    listed = {f"{pub.name}/{p.relative_to(pub).as_posix()}" for p in files}
    for k in sorted(set(outputs) ^ listed):
        problems.append(f"{k}: {'not in public/' if k in outputs else 'not in manifest.json'}")
    for p in files:
        k = f"{pub.name}/{p.relative_to(pub).as_posix()}"
        if k in outputs:
            data = p.read_bytes()
            if len(data) != outputs[k]["bytes"] or hashlib.sha256(data).hexdigest() != outputs[k]["sha256"]:
                problems.append(f"{k}: bytes or sha256 differ from manifest.json")
    if problems:
        print("\n".join(problems), file=sys.stderr)
        raise SystemExit(1)
    every = sorted(p for p in pub.rglob("*") if p.is_file())
    public_total = sum(p.stat().st_size for p in every)
    # ASSETS.md には、このスクリプトが扱う素材とサムネイルだけを書く（テンプレートの他の画像は消す予定のため）
    counted = files + [pub / "thumbnail.png"]
    total = sum(p.stat().st_size for p in counted)
    by_dir: dict[str, int] = {}
    for p in counted:
        top = p.relative_to(pub).parts[0] if len(p.relative_to(pub).parts) > 1 else p.name
        by_dir[top] = by_dir.get(top, 0) + p.stat().st_size
    tiers = {t: sum((pub / f).stat().st_size for f in fs) for t, fs in tier_sets(catalog).items()}
    summary = {"public_total": public_total, "assets_and_thumbnail": total, "by_dir": by_dir, "tier_download": tiers}
    print(json.dumps(summary, indent=1))
    if args.check:
        return
    if args.out is None:
        ap.error("--out is required unless --check")

    lines = [
        "# 素材の出典",
        "",
        "`public/` の素材は、下の表の CC0 の素材（Poly Haven・ambientCG・OpenGameArt / Freesound）と、テンプレートの"
        "サムネイルです。リポジトリの MIT ライセンスの対象外です。",
        "",
        "このファイルは `scripts/assets/report.py` が `scripts/assets/manifest.json` から作ります。手で直さず、"
        "下の手順で作り直してください。",
        "",
        "## 作り直す手順",
        "",
        "元ファイルはリポジトリに入れません。リポジトリの外の空のディレクトリ（下の `<取得先>`）に取得します。",
        "",
        "```bash",
        "py='uv run --no-project --python 3.14 --with pillow --with numpy --with imageio-ffmpeg python -I'",
        "$py scripts/assets/fetch.py --dest <取得先>                       # 取得と SHA-256 の記録（sources）",
        "$py scripts/assets/build_textures.py --src <取得先> --out public  # public/tex/、scripts/assets/stats.json",
        "$py scripts/assets/build_models.py --src <取得先> --out public    # public/models/（npx の glTF-Transform 4）",
        "$py scripts/assets/build_audio.py --src <取得先> --out public     # public/audio/",
        "$py scripts/assets/render_stats.py --out src/world/assetStats.ts # テクスチャの統計",
        "python3 -I scripts/assets/report.py --public public --out ASSETS.md",
        "```",
        "",
        "取得元・作り方の設定は `scripts/assets/catalog.json` にあります。",
        "",
        "## ライセンス",
        "",
        "- Poly Haven: すべて CC0 1.0（https://polyhaven.com/license）",
        "- ambientCG: すべて CC0 1.0（https://docs.ambientcg.com/license/）",
        "- OpenGameArt「beach ocean waves」: CC0 1.0。元の録音 Freesound #18363（jasinski）も CC0 1.0"
        "（https://freesound.org/people/jasinski/sounds/18363/）",
        "",
        "## ファイルの一覧",
        "",
        "| 公開パス | 種類 | 出典（題名 — 作者） | URL | ライセンス | 元ファイル（名前・解像度・SHA-256） | 加工 | 取得日 |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for k, o in outputs.items():
        src = manifest["sources"][o["source"]]
        who = "、".join(src["authors"])
        url = src["page"] + (f"<br>元の録音: {src['origin']}" if "origin" in src else "")
        mods = o["modifications"]
        if o["kind"] == "model":
            mods = f"{o['triangles']:,} 三角形。" + mods
        lines.append(
            f"| `{k}` | {KIND[o['kind']]} | {src['title']} — {who} | {url} | {src['licence']} | "
            f"{originals(src, o)} | {mods} | {src['retrieved']} |"
        )
    lines += [
        "",
        "## テンプレートの素材",
        "",
        "| 公開パス | 内容 |",
        "|---|---|",
        "| `public/thumbnail.png` | XRift のワールドテンプレート（WebXR-JP/xrift-world-template、MIT）の画像。"
        "完成時にこのワールドのスクリーンショットに差し替える |",
        "",
        "## 大きさ",
        "",
        f"- 素材（`tex`・`models`・`audio`）と `thumbnail.png` の合計: {total:,} B（{total / 1e6:.2f} MB）",
    ]
    for d in sorted(by_dir):
        lines.append(f"  - `{d}`: {by_dir[d]:,} B（{by_dir[d] / 1e6:.2f} MB）")
    lines += [
        f"- 1 台が読む量（設計どおりの場合）: high {tiers['high']:,} B（{tiers['high'] / 1e6:.2f} MB）、"
        f"low {tiers['low']:,} B（{tiers['low'] / 1e6:.2f} MB）",
        "  - high: 地形と岩の配列は `tex/1k` の色・法線と `tex/512` の ARM、ヤシの幹は `tex/1k`、流木の小枝は `tex/512`",
        "  - low: 配列は `tex/512` の色・法線と `tex/256` の ARM、ヤシの幹と流木は `tex/512`",
        "  - どちらもモデルと音は共通",
        "",
    ]
    args.out.write_text("\n".join(lines), "utf-8")


if __name__ == "__main__":
    main()
