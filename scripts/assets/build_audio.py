"""catalog.json の audio を public/audio/ に MP3 で書き出す。

使い方（リポジトリの直下で。imageio-ffmpeg の静的な ffmpeg を使う）:
  uv run --no-project --python 3.14 --with pillow --with numpy --with imageio-ffmpeg \
    python -I scripts/assets/build_audio.py --src <取得先> --out public

ffmpeg -i <flac> -ac 1 -af loudnorm=I=-20:TP=-2 -ar 44100 -c:a libmp3lame -b:a 96k <mp3>
（モノラル、ラウドネスを −20 LUFS・true peak −2 dBTP にそろえ、MP3 96 kbps。iOS Safari の decodeAudioData のため MP3。
loudnorm は内部で 192 kHz に上げるので、-ar で元の 44.1 kHz に戻す。付けないと 48 kHz で書き出される）
"""

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

import imageio_ffmpeg

HERE = Path(__file__).resolve().parent
CATALOG = HERE / "catalog.json"
MANIFEST = HERE / "manifest.json"
FILTER = "loudnorm=I=-20:TP=-2"


def probe(ff: str, path: Path) -> dict:
    r = subprocess.run([ff, "-hide_banner", "-i", str(path)], capture_output=True, text=True)
    text = r.stderr
    dur = re.search(r"Duration: (\d+):(\d+):([\d.]+)", text)
    rate = re.search(r"(\d+) Hz, (mono|stereo)", text)
    secs = int(dur.group(1)) * 3600 + int(dur.group(2)) * 60 + float(dur.group(3)) if dur else None
    return {"seconds": secs, "rate": int(rate.group(1)) if rate else None, "layout": rate.group(2) if rate else None}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    args = ap.parse_args()
    catalog = json.loads(CATALOG.read_text("utf-8"))
    ff = imageio_ffmpeg.get_ffmpeg_exe()
    version = subprocess.run([ff, "-version"], capture_output=True, text=True).stdout.splitlines()[0]
    outputs: dict[str, dict] = {}
    (args.out / "audio").mkdir(parents=True, exist_ok=True)
    for name, a in catalog["audio"].items():
        sid = a["source"]
        spec = catalog["sources"][sid]
        src = args.src / spec["provider"] / sid / a["from"]
        dst = args.out / "audio" / f"{name}.mp3"
        cmd = [ff, "-hide_banner", "-loglevel", "error", "-y", "-i", str(src), "-ac", "1", "-af", FILTER]
        cmd += ["-ar", "44100", "-c:a", "libmp3lame", "-b:a", "96k", str(dst)]
        subprocess.run(cmd, check=True)
        data = dst.read_bytes()
        pin, pout = probe(ff, src), probe(ff, dst)
        outputs[f"{args.out.name}/audio/{name}.mp3"] = {
            "source": sid,
            "kind": "audio",
            "from": [a["from"]],
            "seconds": pout["seconds"],
            "sampleRate": pout["rate"],
            "modifications": (
                f"{pin['layout']} {pin['rate']} Hz・{pin['seconds']:.2f} s の FLAC をモノラルにし、"
                f"{FILTER}（−20 LUFS、true peak −2 dBTP）、MP3 96 kbps・{pout['rate']} Hz で書き出し"
            ),
            "bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
        print(f"{name}: {pin} -> {pout}, {len(data)} bytes", file=sys.stderr)
    manifest = json.loads(MANIFEST.read_text("utf-8"))
    allout = manifest.setdefault("outputs", {})
    allout.update(outputs)
    manifest["outputs"] = dict(sorted(allout.items()))
    manifest.setdefault("tools", {})["ffmpeg"] = version
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", "utf-8")


if __name__ == "__main__":
    main()
