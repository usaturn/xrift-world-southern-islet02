"""catalog.json の CC0 素材の元ファイルを取得し、manifest.json の sources を書く。

使い方（リポジトリの直下で。元ファイルはリポジトリの外に置く）:
  uv run --no-project --python 3.14 --with pillow --with numpy \
    python -I scripts/assets/fetch.py --dest <取得先>

- Poly Haven: https://api.polyhaven.com/files/<id> の 1k の jpg（テクスチャ）か 1k の gltf と付属ファイル（モデル）。
  API の md5 とバイト数で照合する。作者は https://api.polyhaven.com/info/<id> から取る。
- ambientCG: https://ambientcg.com/api/v2/full_json?id=<id>&include=downloadData の 1K-JPG の zip（q= の検索は Ground060 を返さない）。
  catalog.json の members だけを、パスを持たない名前で取り出す。
- OpenGameArt: catalog.json の files の URL。
既に同じバイト数（Poly Haven は md5 も）のファイルがあれば取り直さない。
"""

import argparse
import hashlib
import io
import json
import sys
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

from PIL import Image

HERE = Path(__file__).resolve().parent
CATALOG = HERE / "catalog.json"
MANIFEST = HERE / "manifest.json"
UA = {"User-Agent": "asset-fetch/1.0"}
LICENCE = {
    "polyhaven": ("CC0 1.0", "https://polyhaven.com/license"),
    "ambientcg": ("CC0 1.0", "https://docs.ambientcg.com/license/"),
}


def get(url: str) -> bytes:
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def get_json(url: str) -> dict:
    return json.loads(get(url).decode("utf-8"))


def safe_rel(rel: str) -> PurePosixPath:
    p = PurePosixPath(rel)
    if p.is_absolute() or ".." in p.parts or not p.parts:
        raise SystemExit(f"unsafe path in source listing: {rel!r}")
    return p


def digest(data: bytes) -> tuple[str, str]:
    return hashlib.sha256(data).hexdigest(), hashlib.md5(data).hexdigest()


def resolution(name: str, data: bytes) -> list[int] | None:
    if not name.lower().endswith((".jpg", ".jpeg", ".png")):
        return None
    with Image.open(io.BytesIO(data)) as im:
        return [im.width, im.height]


def fetch_file(url: str, dest: Path, size: int | None, md5: str | None) -> bytes:
    if dest.is_file():
        data = dest.read_bytes()
        if (size is None or len(data) == size) and (md5 is None or digest(data)[1] == md5):
            return data
    data = get(url)
    if size is not None and len(data) != size:
        raise SystemExit(f"size mismatch for {url}: {len(data)} != {size}")
    if md5 is not None and digest(data)[1] != md5:
        raise SystemExit(f"md5 mismatch for {url}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part")
    tmp.write_bytes(data)
    tmp.replace(dest)
    return data


def record(name: str, url: str, data: bytes) -> dict:
    sha, md5 = digest(data)
    rec = {"name": name, "url": url, "bytes": len(data), "sha256": sha, "md5": md5}
    res = resolution(name, data)
    if res:
        rec["resolution"] = res
    return rec


def polyhaven(sid: str, spec: dict, root: Path) -> dict:
    files = get_json(f"https://api.polyhaven.com/files/{sid}")
    info = get_json(f"https://api.polyhaven.com/info/{sid}")
    out: list[dict] = []
    if spec["kind"] == "texture":
        for m in spec["maps"]:
            f = files[m]["1k"]["jpg"]
            name = safe_rel(PurePosixPath(urllib.parse.urlparse(f["url"]).path).name)
            data = fetch_file(f["url"], root / name, f["size"], f["md5"])
            out.append(record(str(name), f["url"], data))
    else:
        g = files["gltf"]["1k"]["gltf"]
        name = safe_rel(PurePosixPath(urllib.parse.urlparse(g["url"]).path).name)
        data = fetch_file(g["url"], root / name, g["size"], g["md5"])
        out.append(record(str(name), g["url"], data))
        for rel, f in sorted(g["include"].items()):
            p = safe_rel(rel)
            data = fetch_file(f["url"], root / p, f["size"], f["md5"])
            out.append(record(str(p), f["url"], data))
    lic, lic_url = LICENCE["polyhaven"]
    authors = [n if role == "All" else f"{n} ({role})" for n, role in info["authors"].items()]
    rec = {
        "provider": "Poly Haven",
        "title": info["name"],
        "authors": authors,
        "page": f"https://polyhaven.com/a/{sid}",
        "licence": lic,
        "licence_url": lic_url,
        "files": out,
    }
    if spec["kind"] == "model":
        rec["polycount"] = info.get("polycount")
        rec["dimensions_mm"] = [round(v, 1) for v in info.get("dimensions", [])]
    else:
        rec["dimensions_mm"] = [round(v, 1) for v in info.get("dimensions", [])]
    return rec


def ambientcg(sid: str, spec: dict, root: Path) -> dict:
    q = urllib.parse.urlencode({"id": sid, "include": "downloadData"})
    meta = get_json(f"https://ambientcg.com/api/v2/full_json?{q}")
    asset = next(a for a in meta["foundAssets"] if a["assetId"] == sid)
    dl = None
    for cat in asset["downloadFolders"]["default"]["downloadFiletypeCategories"].values():
        for d in cat["downloads"]:
            if d.get("attribute") == spec["archive"]:
                dl = d
    if dl is None:
        raise SystemExit(f"{sid}: no {spec['archive']} download")
    zname = safe_rel(dl["fileName"])
    zdata = fetch_file(dl["downloadLink"], root / zname, dl["size"], None)
    out = []
    with zipfile.ZipFile(io.BytesIO(zdata)) as z:
        names = set(z.namelist())
        for member in spec["members"].values():
            if "/" in member or "\\" in member or member not in names:
                raise SystemExit(f"{sid}: member {member!r} missing or not a plain name")
            data = z.read(member)
            (root / member).write_bytes(data)
            rec = record(member, dl["downloadLink"] + f" ({zname} の中)", data)
            out.append(rec)
    lic, lic_url = LICENCE["ambientcg"]
    sha, md5 = digest(zdata)
    return {
        "provider": "ambientCG",
        "title": asset["displayName"],
        "authors": ["ambientCG (Lennart Demes)"],
        "page": asset["shortLink"],
        "licence": lic,
        "licence_url": lic_url,
        "archive": {"name": str(zname), "url": dl["downloadLink"], "bytes": len(zdata), "sha256": sha, "md5": md5},
        "files": out,
    }


def opengameart(sid: str, spec: dict, root: Path) -> dict:
    out = []
    for url in spec["files"]:
        name = safe_rel(PurePosixPath(urllib.parse.urlparse(url).path).name)
        data = fetch_file(url, root / name, None, None)
        out.append(record(str(name), url, data))
    return {
        "provider": "OpenGameArt",
        "title": spec["title"],
        "authors": spec["authors"],
        "page": spec["page"],
        "origin": spec["origin"],
        "licence": spec["licence"],
        "licence_url": spec["licence_url"],
        "files": out,
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dest", required=True, type=Path)
    ap.add_argument("--only", nargs="*", help="取得する source id（省略で全部）")
    args = ap.parse_args()
    catalog = json.loads(CATALOG.read_text("utf-8"))
    manifest = json.loads(MANIFEST.read_text("utf-8")) if MANIFEST.is_file() else {}
    sources = manifest.setdefault("sources", {})
    for sid, spec in catalog["sources"].items():
        if args.only and sid not in args.only:
            continue
        root = args.dest / spec["provider"] / sid
        root.mkdir(parents=True, exist_ok=True)
        rec = {"polyhaven": polyhaven, "ambientcg": ambientcg, "opengameart": opengameart}[spec["provider"]](
            sid, spec, root
        )
        rec["retrieved"] = catalog["retrieved"]
        sources[sid] = rec
        print(f"{sid}: {len(rec['files'])} files", file=sys.stderr)
    manifest["sources"] = dict(sorted(sources.items()))
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", "utf-8")


if __name__ == "__main__":
    main()
