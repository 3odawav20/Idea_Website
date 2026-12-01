"""Package the static cPanel application and only the approved lightweight uint8 ONNX models (<60 MB target)."""
import argparse
import hashlib
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
RUNTIME_MODELS = {
    "segformer_b0_uint8.onnx",
    "yolo11n_seg_uint8.onnx",
    "mobilesam_encoder_uint8.onnx",
    "mobilesam_decoder_uint8.onnx",
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Path to a new static ZIP archive")
    parser.add_argument("--mount", default="ai-room-visualizer", choices=["ai-room-visualizer", "idea-visualizer"])
    args = parser.parse_args()
    dist = ROOT / "dist"
    required = [
        dist / "index.html",
        dist / ".htaccess",
        dist / "local-catalogue.json",
        *(dist / "models" / name for name in RUNTIME_MODELS),
    ]
    missing = [str(path) for path in required if not path.is_file()]
    if missing:
        parser.error("Run npm run build before packaging. Missing " + ", ".join(missing))

    manifest = json.loads((dist / "models" / "manifest.json").read_text(encoding="utf-8"))
    models = [entry for entry in manifest["models"] if entry["file"] in RUNTIME_MODELS]
    if {entry["file"] for entry in models} != RUNTIME_MODELS:
        parser.error("The compiled model manifest is incomplete")

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(args.output, "w", compression=ZIP_DEFLATED, compresslevel=6) as archive:
        for file in sorted(dist.rglob("*")):
            if not file.is_file():
                continue
            path = file.relative_to(dist)
            if path.parts[0] == "api" or file.suffix.lower() in {".php", ".py", ".pth"}:
                continue
            if path.parts[0] == "models" and (file.name == "manifest.json" or file.name not in RUNTIME_MODELS):
                continue
            if path.parts[0] == "runtime" and file.name != "opencv.js":
                continue
            archive.write(file, f"{args.mount}/" + path.as_posix())
        archive.writestr(
            f"{args.mount}/models/manifest.json",
            json.dumps({"models": models}, indent=2) + "\n",
        )
        for file in sorted((ROOT / "licenses").iterdir()):
            if file.is_file():
                archive.write(file, f"{args.mount}/licenses/" + file.name)

    with ZipFile(args.output, "r") as zf:
        file_count = len(zf.infolist())

    size_bytes = args.output.stat().st_size
    size_mib = size_bytes / (1024 * 1024)
    digest = sha256_file(args.output)
    if size_bytes >= 60 * 1024 * 1024:
        raise RuntimeError(f"ZIP exceeds 60 MiB gate ({size_mib:.2f} MiB)")

    print(
        json.dumps(
            {
                "zip_path": str(args.output),
                "size_bytes": size_bytes,
                "size_mb_decimal": round(size_bytes / 1_000_000, 2),
                "size_mib": round(size_mib, 2),
                "file_count": file_count,
                "sha256": digest,
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
