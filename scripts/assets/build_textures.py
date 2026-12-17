"""catalog.json の textures を public/tex/ に書き出し、テクスチャの統計を求める。

使い方（リポジトリの直下で）:
  uv run --no-project --python 3.14 --with pillow --with numpy \
    python -I scripts/assets/build_textures.py --src <取得先> --out public [--stats src/world/assetStats.ts]

- 1k の組は catalog の size1k のまま、512 の組は Lanczos で半分に縮める。地形と岩の配列に入る組（array: true）は、
  配列の ARM の大きさ（high 512²・low 256²）に合わせて tex/256/ にも ARM を出す（512² は tex/512/ のものを使う）。
- 色は sRGB の JPEG（砂は q90 4:4:4、それ以外は q82 4:2:0）、法線は q90 4:4:4、ARM（ambientCG は AO・粗さ・高さを
  R・G・B に詰めた arh）は q85 4:4:4。
- 統計（線形 RGB の平均・粗さの平均・砂の風紋の向き）を scripts/assets/stats.json に書く。--stats を付けると、
  同じ値で src/world/assetStats.ts を書き直す（render_stats.py の書式）。
- 単体の変換（build_models.py が GLB のテクスチャに使う）:
  build_textures.py --encode <in> <out> --kind color|normal|data --size W H [--degreen]
  --degreen は緑が勝つ画素（G > 1.08·R かつ G > B）を、線形の輝度を保って灰色に寄せる。
"""

import argparse
import hashlib
import io
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
CATALOG = HERE / "catalog.json"
MANIFEST = HERE / "manifest.json"
STATS = HERE / "stats.json"
PH_SUFFIX = {"Diffuse": "diff", "nor_gl": "nor_gl", "arm": "arm"}
KIND_ENC = {"normal": "normal", "data": "data"}


def srgb_to_linear(c: np.ndarray) -> np.ndarray:
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(c: np.ndarray) -> np.ndarray:
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(c, 1 / 2.4) - 0.055)


def encode(img: Image.Image, enc: dict) -> bytes:
    b = io.BytesIO()
    img.save(
        b,
        "JPEG",
        quality=enc["quality"],
        subsampling=enc["subsampling"],
        progressive=enc["progressive"],
        optimize=True,
    )
    return b.getvalue()


def degreen(img: Image.Image) -> tuple[Image.Image, float, float]:
    """緑が勝つ画素を、線形の輝度を保って灰色に寄せる。戻り値は (画像, 対象の画素の割合, 処理後に残った割合)。"""
    a = np.asarray(img.convert("RGB"), dtype=np.float64) / 255.0
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    hit = (g > 1.08 * r) & (g > b)
    # 境目に段を作らず、JPEG の色差の誤差で緑が戻らないよう、G/R が 0.98〜1.05、G − B が 0〜2/255 の間で重みを上げる
    # （G > 1.08·R かつ G > B の画素は必ず重み 1）
    w = np.clip((g / np.maximum(r, 1e-4) - 0.98) / 0.07, 0.0, 1.0) * np.clip((g - b) * 255.0 / 2.0, 0.0, 1.0)
    lin = srgb_to_linear(a)
    y = lin @ np.array([0.2126, 0.7152, 0.0722])
    gray = np.repeat(y[..., None], 3, axis=2)
    out = lin * (1.0 - w[..., None]) + gray * w[..., None]
    srgb = np.round(linear_to_srgb(out) * 255.0).astype(np.uint8)
    o = srgb.astype(np.float64) / 255.0
    left = (o[..., 1] > 1.08 * o[..., 0]) & (o[..., 1] > o[..., 2])
    return Image.fromarray(srgb, "RGB"), float(hit.mean()), float(left.mean())


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def source_path(src: Path, catalog: dict, sid: str, member: str) -> Path:
    spec = catalog["sources"][sid]
    root = src / spec["provider"] / sid
    if spec["provider"] == "ambientcg":
        return root / spec["members"][member]
    return root / f"{sid}_{PH_SUFFIX[member]}_1k.jpg"


def load_map(src: Path, catalog: dict, sid: str, desc: dict) -> tuple[Image.Image, list[str]]:
    if "pack" in desc:
        paths = [source_path(src, catalog, sid, m) for m in desc["pack"]]
        chans = [np.asarray(Image.open(p).convert("L")) for p in paths]
        return Image.fromarray(np.dstack(chans), "RGB"), [p.name for p in paths]
    p = source_path(src, catalog, sid, desc["from"])
    return Image.open(p).convert("RGB"), [p.name]


def ripple_angle(normal: Image.Image, height: Image.Image | None) -> dict:
    """法線の x・y の power spectrum から風紋の山の向きを求める。

    角度は画像の座標で、+u（右）から +v（下、画像の行の順）へ測る（rad、[−π/2, π/2)）。DataArrayTexture に getImageData の
    行の順のまま詰めると v = 0 が画像の上の行になるので、その UV の向きと同じ。山の線の向き = 波数ベクトルの向き + 90°。
    """

    def spectrum_angle(planes: list[np.ndarray]) -> tuple[float, float, float]:
        h, w = planes[0].shape
        fy = np.fft.fftfreq(h)[:, None] * h  # 1 タイルあたりの周期数（行 = +v）
        fx = np.fft.fftfreq(w)[None, :] * w
        p = sum(np.abs(np.fft.fft2(q - q.mean())) ** 2 for q in planes)
        k = np.hypot(fx, fy)
        band = (k >= 4) & (k <= 60)
        pb = np.where(band, p, 0.0)
        # 軸の向き（180° の不定）の平均: 二倍角の重み付き平均
        th = np.arctan2(fy, fx)
        c2 = float((pb * np.cos(2 * th)).sum())
        s2 = float((pb * np.sin(2 * th)).sum())
        k_dir = 0.5 * math.atan2(s2, c2)
        coherence = math.hypot(c2, s2) / float(pb.sum())
        iy, ix = np.unravel_index(int(np.argmax(pb)), pb.shape)
        cycles = float(k[iy, ix])
        return k_dir, coherence, cycles

    a = np.asarray(normal, dtype=np.float64) / 255.0 * 2.0 - 1.0
    k_dir, coh, cycles = spectrum_angle([a[..., 0], a[..., 1]])
    crest = (k_dir + math.pi / 2 + math.pi / 2) % math.pi - math.pi / 2
    out = {"rippleAngle": crest, "rippleCoherence": coh, "rippleCyclesPerTile": cycles}
    if height is not None:
        hk, hcoh, hcyc = spectrum_angle([np.asarray(height.convert("L"), dtype=np.float64) / 255.0])
        out["rippleAngleFromHeight"] = (hk + math.pi) % math.pi - math.pi / 2
        out["rippleCoherenceFromHeight"] = hcoh
    return out


def color_stats(img: Image.Image) -> dict:
    a = np.asarray(img.convert("RGB"), dtype=np.float64) / 255.0
    lin = srgb_to_linear(a).reshape(-1, 3)
    mean = lin.mean(axis=0)
    lum = lin @ np.array([0.2126, 0.7152, 0.0722])
    return {"meanLinear": [round(float(v), 4) for v in mean], "lumLinear": round(float(lum.mean()), 4)}


def build_all(src: Path, out: Path, catalog: dict) -> tuple[dict, dict]:
    outputs: dict[str, dict] = {}
    stats: dict[str, dict] = {}
    encs = catalog["encodings"]
    for name, t in catalog["textures"].items():
        sid = t["source"]
        w1, h1 = t["size1k"]
        maps = {
            "color": (t["color"], encs[t["color"]["encoding"]], "color"),
            "normal": (t["normal"], encs["normal"], "normal"),
            t["data"]["suffix"]: (t["data"], encs["data"], "data"),
        }
        sizes: dict[str, tuple[int, int]] = {}
        if "1k" in t["tiers"]:
            sizes["1k"] = (w1, h1)
        if "512" in t["tiers"]:
            sizes["512"] = (w1 // 2, h1 // 2)
        loaded = {key: load_map(src, catalog, sid, desc) for key, (desc, _, _) in maps.items()}
        for tier, (w, h) in sizes.items():
            for key, (desc, enc, kind) in maps.items():
                img, from_names = loaded[key]
                if img.size != (w1, h1):
                    raise SystemExit(f"{name}/{key}: source is {img.size}, expected {(w1, h1)}")
                res = img if (w, h) == img.size else img.resize((w, h), Image.LANCZOS)
                data = encode(res, enc)
                rel = Path("tex") / tier / f"{name}_{key}.jpg"
                dst = out / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes(data)
                mods = []
                if "pack" in desc:
                    mods.append(f"{'・'.join(desc['pack'])} を R・G・B に詰めた")
                if (w, h) != img.size:
                    mods.append(f"Lanczos で {w}×{h} に縮小")
                mods.append(enc["label"] + " で再圧縮")
                outputs[str(Path(out.name) / rel)] = {
                    "source": sid,
                    "kind": f"texture/{kind}",
                    "from": from_names,
                    "resolution": [w, h],
                    "modifications": "、".join(mods),
                    "bytes": len(data),
                    "sha256": sha256(data),
                }
        if t["array"]:
            # 配列の low の ARM（256²）。high の ARM（512²）は tex/512/ の同じ名前のものを使う
            key = t["data"]["suffix"]
            desc, enc, _ = maps[key]
            img, from_names = loaded[key]
            res = img.resize((w1 // 4, h1 // 4), Image.LANCZOS)
            data = encode(res, enc)
            rel = Path("tex") / "256" / f"{name}_{key}.jpg"
            (out / rel).parent.mkdir(parents=True, exist_ok=True)
            (out / rel).write_bytes(data)
            mods = []
            if "pack" in desc:
                mods.append(f"{'・'.join(desc['pack'])} を R・G・B に詰めた")
            mods.append(f"Lanczos で {w1 // 4}×{h1 // 4} に縮小（配列テクスチャの low の ARM）")
            mods.append(enc["label"] + " で再圧縮")
            outputs[str(Path(out.name) / rel)] = {
                "source": sid,
                "kind": "texture/data",
                "from": from_names,
                "resolution": [w1 // 4, h1 // 4],
                "modifications": "、".join(mods),
                "bytes": len(data),
                "sha256": sha256(data),
            }
        # 統計は GPU が読むもの（1k の組があればそれ、無ければ 512）から取る
        tier = "1k" if "1k" in sizes else "512"
        col = Image.open(out / "tex" / tier / f"{name}_color.jpg")
        dat = np.asarray(Image.open(out / "tex" / tier / f"{name}_{t['data']['suffix']}.jpg").convert("RGB"))
        s = color_stats(col)
        s["roughMean"] = round(float(dat[..., 1].mean() / 255.0), 4)
        s["aoMean"] = round(float(dat[..., 0].mean() / 255.0), 4)
        if t.get("ripples"):
            nrm = Image.open(out / "tex" / tier / f"{name}_normal.jpg").convert("RGB")
            hgt = Image.fromarray(dat[..., 2], "L")
            r = ripple_angle(nrm, hgt)
            s.update({k: round(v, 4) for k, v in r.items()})
        stats[name] = s
        print(f"{name}: {s}", file=sys.stderr)
    return outputs, stats


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", type=Path)
    ap.add_argument("--out", type=Path)
    ap.add_argument("--stats", type=Path, help="書き直す src/world/assetStats.ts")
    ap.add_argument("--encode", nargs=2, type=Path, metavar=("IN", "OUT"))
    ap.add_argument("--kind", choices=["color", "normal", "data"])
    ap.add_argument("--size", nargs=2, type=int, metavar=("W", "H"))
    ap.add_argument("--degreen", action="store_true")
    args = ap.parse_args()
    catalog = json.loads(CATALOG.read_text("utf-8"))

    if args.encode:
        src, dst = args.encode
        img = Image.open(src).convert("RGB")
        info: dict = {"in": [img.width, img.height]}
        if args.size and tuple(args.size) != img.size:
            img = img.resize(tuple(args.size), Image.LANCZOS)
        if args.degreen:
            # 縮小の後に掛ける（Lanczos の混ぜ合わせで緑が戻らないように）
            img, hit, _ = degreen(img)
            info.update(greenBefore=round(hit, 5))
        enc = catalog["encodings"][KIND_ENC.get(args.kind, "color")]
        dst.write_bytes(encode(img, enc))
        info.update(out=[img.width, img.height], encoding=enc["label"])
        if args.degreen:
            # JPEG に書いた後に残った緑の画素（G > 1.08·R かつ G > B）の割合
            e = np.asarray(Image.open(dst).convert("RGB"), dtype=np.float64)
            info.update(greenAfter=round(float(((e[..., 1] > 1.08 * e[..., 0]) & (e[..., 1] > e[..., 2])).mean()), 5))
        if args.kind == "color":
            info.update(color_stats(Image.open(dst)))
        print(json.dumps(info))
        return

    if args.src is None or args.out is None:
        ap.error("--src and --out are required")
    outputs, stats = build_all(args.src, args.out, catalog)
    manifest = json.loads(MANIFEST.read_text("utf-8"))
    allout = manifest.setdefault("outputs", {})
    for k in [k for k in allout if k.startswith(f"{args.out.name}/tex/")]:
        del allout[k]
    allout.update(outputs)
    manifest["outputs"] = dict(sorted(allout.items()))
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", "utf-8")
    old = json.loads(STATS.read_text("utf-8")) if STATS.is_file() else {}
    old.update(stats)
    STATS.write_text(json.dumps(dict(sorted(old.items())), ensure_ascii=False, indent=2) + "\n", "utf-8")
    if args.stats:
        import subprocess

        subprocess.run(
            [sys.executable, "-I", str(HERE / "render_stats.py"), "--out", str(args.stats)],
            check=True,
        )


if __name__ == "__main__":
    main()
