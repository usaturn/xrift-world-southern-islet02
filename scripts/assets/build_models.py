"""catalog.json の models を public/models/ に書き出す。

使い方（リポジトリの直下で。npx と glTF-Transform 4 を使う）:
  uv run --no-project --python 3.14 --with pillow --with numpy \
    python -I scripts/assets/build_models.py --src <取得先> --out public

手順（モデルごと）:
  1. npx -y @gltf-transform/cli@4 weld → simplify --ratio R --error E → quantize（KHR_mesh_quantization。GLTFLoader が
     デコーダ無しで読む）
  2. copy で .gltf と別ファイルの画像に開き、画像を元の 1k から Pillow の Lanczos で 512 に縮めて詰め直す。
     色は q82 4:2:0、法線は q90 4:4:4、ARM は q85 4:4:4（glTF-Transform の resize は sharp の既定の 4:2:0 で法線を
     書き出すため使わない）。岩（degreen: true）は色の緑の草を build_textures.py --degreen で灰色に寄せる。
  3. copy で 1 つの .glb にまとめる。
"""

import argparse
import hashlib
import json
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
CATALOG = HERE / "catalog.json"
MANIFEST = HERE / "manifest.json"
STATS = HERE / "stats.json"
GT = ["npx", "-y", "@gltf-transform/cli@4"]
ENC_LABEL = {"color": "q82 4:2:0", "normal": "q90 4:4:4", "data": "q85 4:4:4"}


def gt(*args: str) -> str:
    r = subprocess.run([*GT, *args], check=True, capture_output=True, text=True)
    return r.stdout + r.stderr


def image_roles(doc: dict) -> dict[int, str]:
    roles: dict[int, str] = {}
    tex = doc.get("textures", [])

    def mark(ref: dict | None, role: str) -> None:
        if ref is None:
            return
        src = tex[ref["index"]]["source"]
        if roles.get(src, role) != role:
            raise SystemExit(f"image {src} is used as both {roles[src]} and {role}")
        roles[src] = role

    for m in doc.get("materials", []):
        pbr = m.get("pbrMetallicRoughness", {})
        mark(pbr.get("baseColorTexture"), "color")
        mark(pbr.get("metallicRoughnessTexture"), "data")
        mark(m.get("occlusionTexture"), "data")
        mark(m.get("normalTexture"), "normal")
    return roles


def glb_summary(path: Path) -> dict:
    data = path.read_bytes()
    magic, _, _ = struct.unpack_from("<III", data, 0)
    if magic != 0x46546C67:
        raise SystemExit(f"{path} is not a GLB")
    jlen, jtype = struct.unpack_from("<II", data, 12)
    doc = json.loads(data[20 : 20 + jlen].decode("utf-8"))
    tris = 0
    verts = 0
    for mesh in doc.get("meshes", []):
        for p in mesh["primitives"]:
            if p.get("mode", 4) != 4:
                raise SystemExit(f"{path}: non-triangle primitive")
            verts += doc["accessors"][p["attributes"]["POSITION"]]["count"]
            tris += doc["accessors"][p["indices"]]["count"] // 3
    return {
        "triangles": tris,
        "vertices": verts,
        "extensionsRequired": doc.get("extensionsRequired", []),
        "images": [i.get("mimeType") for i in doc.get("images", [])],
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--only", nargs="*")
    args = ap.parse_args()
    catalog = json.loads(CATALOG.read_text("utf-8"))
    version = gt("--version").strip().splitlines()[-1]
    outputs: dict[str, dict] = {}
    model_stats: dict[str, dict] = {}
    (args.out / "models").mkdir(parents=True, exist_ok=True)
    for name, m in catalog["models"].items():
        if args.only and name not in args.only:
            continue
        sid = m["source"]
        spec = catalog["sources"][sid]
        src = args.src / spec["provider"] / sid / f"{sid}_1k.gltf"
        work = Path(tempfile.mkdtemp(prefix=f"model-{name}-"))
        try:
            ratio, err = m["simplify"]
            gt("weld", str(src), str(work / "w.glb"))
            gt("simplify", str(work / "w.glb"), str(work / "s.glb"), "--ratio", str(ratio), "--error", str(err))
            gt("quantize", str(work / "s.glb"), str(work / "q.glb"))
            unpacked = work / "u"
            unpacked.mkdir()
            gt("copy", str(work / "q.glb"), str(unpacked / "m.gltf"))
            doc = json.loads((unpacked / "m.gltf").read_text("utf-8"))
            roles = image_roles(doc)
            tex_notes = []
            green = None
            color: dict | None = None
            for idx, img in enumerate(doc.get("images", [])):
                uri = img.get("uri")
                if not uri or "/" in uri or "\\" in uri or uri.startswith("."):
                    raise SystemExit(f"{name}: unexpected image uri {uri!r}")
                role = roles.get(idx)
                if role is None:
                    raise SystemExit(f"{name}: image {idx} has no material role")
                p = unpacked / uri
                tmp = p.with_name("enc_" + p.name)
                cmd = [
                    sys.executable,
                    "-I",
                    str(HERE / "build_textures.py"),
                    "--encode",
                    str(p),
                    str(tmp),
                    "--kind",
                    role,
                    "--size",
                    str(m["texture"]),
                    str(m["texture"]),
                ]
                if role == "color" and m["degreen"]:
                    cmd.append("--degreen")
                info = json.loads(subprocess.run(cmd, check=True, capture_output=True, text=True).stdout)
                tmp.replace(p)
                if "greenBefore" in info:
                    green = {"before": info["greenBefore"], "after": info["greenAfter"]}
                if role == "color":
                    color = {"meanLinear": info["meanLinear"], "lumLinear": info["lumLinear"]}
                tex_notes.append(f"{role} {info['out'][0]}×{info['out'][1]} {ENC_LABEL[role]}")
            dst = args.out / "models" / f"{name}.glb"
            gt("copy", str(unpacked / "m.gltf"), str(dst))
        finally:
            shutil.rmtree(work)
        data = dst.read_bytes()
        summary = glb_summary(dst)
        mods = [
            f"glTF-Transform {version}: weld → simplify --ratio {ratio} --error {err}"
            f"（{summary['triangles']} 三角形）→ quantize（KHR_mesh_quantization）",
            "テクスチャを Pillow の Lanczos で縮小（" + "、".join(tex_notes) + "）",
        ]
        if green is not None:
            mods.append(
                f"色の緑の草（G > 1.08·R かつ G > B）を線形の輝度を保って灰色に寄せた"
                f"（該当画素 {green['before'] * 100:.2f} % → {green['after'] * 100:.2f} %）"
            )
        outputs[f"{args.out.name}/models/{name}.glb"] = {
            "source": sid,
            "kind": "model",
            "from": [f"{sid}_1k.gltf", f"{sid}.bin", "textures/*_1k.jpg"],
            "triangles": summary["triangles"],
            "vertices": summary["vertices"],
            "extensionsRequired": summary["extensionsRequired"],
            "modifications": "、".join(mods),
            "bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
            **({"green": green} if green is not None else {}),
        }
        if color is not None:
            model_stats[name] = color
        print(f"{name}: {summary['triangles']} tris, {len(data)} bytes, green={green}", file=sys.stderr)
    manifest = json.loads(MANIFEST.read_text("utf-8"))
    allout = manifest.setdefault("outputs", {})
    allout.update(outputs)
    manifest["outputs"] = dict(sorted(allout.items()))
    manifest.setdefault("tools", {})["gltf-transform"] = version
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", "utf-8")
    # GLB の色テクスチャの統計（岩の色を輝度の地図にするときの正規化に使う）
    stats = json.loads(STATS.read_text("utf-8")) if STATS.is_file() else {}
    models = stats.setdefault("models", {})
    models.update(model_stats)
    stats["models"] = dict(sorted(models.items()))
    STATS.write_text(json.dumps(stats, ensure_ascii=False, indent=2) + "\n", "utf-8")


if __name__ == "__main__":
    main()
