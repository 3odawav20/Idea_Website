#!/usr/bin/env python3
"""Publish only the tracked static visualizer under the existing deployment lock."""
import hashlib
import importlib.util
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import quote

spec = importlib.util.spec_from_file_location("frontend_publisher", str(Path(__file__).with_name("cpanel-publish-frontend.py")))
frontend = importlib.util.module_from_spec(spec)
spec.loader.exec_module(frontend)

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def served(path, revision):
    return frontend.fetch("/ai-room-visualizer/" + quote(path, safe="/") + "?idea_release=" + revision)

def promote(source, target, staging, sha, fetch=served, health=None):
    if not source.is_dir() or source.is_symlink() or not target.is_dir() or target.is_symlink():
        raise RuntimeError("Invalid visualizer source or destination")
    manifest = json.loads((source / "models/manifest.json").read_text(encoding="utf-8"))
    expected_models = {"segformer_b0_uint8.onnx", "yolo11n_seg_uint8.onnx", "mobilesam_encoder_uint8.onnx", "mobilesam_decoder_uint8.onnx"}
    if {x["file"] for x in manifest["models"]} != expected_models:
        raise RuntimeError("Unexpected model manifest")
    for model in manifest["models"]:
        path = source / "models" / model["file"]
        if path.stat().st_size != model["size_bytes"] or digest(path) != model["sha256"]:
            raise RuntimeError("Model integrity failed: " + model["file"])
    html = (source / "index.html").read_bytes()
    entries = re.findall(rb'/ai-room-visualizer/assets/index-[A-Za-z0-9_-]+\.(?:js|css)', html)
    if len(entries) != 2:
        raise RuntimeError("Invalid visualizer HTML")
    main = next(x.decode().split("/")[-1] for x in entries if x.endswith(b".js"))
    worker = re.search(rb'vision\.worker-[A-Za-z0-9_-]+\.js', (source / "assets" / main).read_bytes())
    if not worker:
        raise RuntimeError("Worker reference missing")
    worker_bytes = (source / "assets" / worker.group().decode()).read_bytes()
    if b"idea-wasm-models-v3" not in worker_bytes or b"Invalid RGBA dimensions" not in worker_bytes:
        raise RuntimeError("Approved adaptive preprocessing and cache fix missing")
    json.loads((source / "local-catalogue.json").read_text(encoding="utf-8"))
    allowed = {"assets", "branding", "models", "rooms", "runtime"}
    files = []
    for src in sorted(source.rglob("*")):
        if src.is_symlink():
            raise RuntimeError("Unexpected source symlink")
        if not src.is_file():
            continue
        rel = src.relative_to(source)
        if rel.as_posix() in (".htaccess", "storefront-entry.js", "index.html"):
            continue
        if rel.as_posix() != "local-catalogue.json" and (rel.parts[0] not in allowed or src.suffix.lower() not in (".js", ".mjs", ".css", ".wasm", ".onnx", ".json", ".png", ".jpg", ".jpeg", ".webp")):
            raise RuntimeError("Unexpected visualizer file " + str(rel))
        files.append(rel)
    files.append(Path("index.html"))
    for rel in files:
        src, dst = source / rel, target / rel
        if dst.is_symlink() or any((target.joinpath(*rel.parts[:i])).is_symlink() for i in range(1, len(rel.parts))):
            raise RuntimeError("Unexpected live symlink " + str(rel))
        if dst.exists() and not dst.is_file():
            raise RuntimeError("Live file collision " + str(rel))
        if dst.is_file() and rel.parts[0] == "assets" and digest(src) != digest(dst):
            raise RuntimeError("Hashed asset collision " + str(rel))
        if dst.is_file() and dst.suffix == ".onnx" and digest(src) != digest(dst):
            raise RuntimeError("Existing model differs: " + str(rel))
    for name in (".htaccess", "storefront-entry.js"):
        if not (target / name).is_file() or (target / name).is_symlink():
            raise RuntimeError("Existing routing configuration missing: " + name)
    routing = {name: digest(target / name) for name in (".htaccess", "storefront-entry.js")}
    old_index = (target / "index.html").read_bytes()
    backup = Path(tempfile.mkdtemp(prefix="visualizer-deploy-" + sha[:12] + "-", dir=str(staging)))
    (backup / "index-before-release.html").write_bytes(old_index)
    changed = []
    for rel in files:
        dst = target / rel
        if dst.is_file() and digest(dst) == digest(source / rel):
            continue
        if dst.is_file():
            previous = backup / "original" / rel
            previous.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(str(dst), str(previous))
        changed.append(rel)
    (backup / "manifest.json").write_text(json.dumps([{"path": rel.as_posix(), "old": digest(target / rel) if (target / rel).is_file() else None, "new": digest(source / rel)} for rel in changed], indent=2))
    print("IDEA_VISUALIZER_BACKUP=" + str(backup), flush=True)
    installed = []
    try:
        for rel in changed:
            dst = target / rel
            prior = backup / "original" / rel
            if (digest(dst) if dst.is_file() else None) != (digest(prior) if prior.is_file() else None):
                raise RuntimeError("Concurrent visualizer change " + str(rel))
            frontend.atomic_copy(source / rel, dst, dst.stat().st_mode & 0o777 if dst.exists() else 0o644)
            installed.append(rel)
        for rel in files:
            src = source / rel
            path = "" if rel.as_posix() == "index.html" else rel.as_posix()
            revision = digest(src)[:12]
            if digest(target / rel) != digest(src) or hashlib.sha256(fetch(path, revision)).hexdigest() != digest(src):
                raise RuntimeError("Served visualizer mismatch: " + str(rel))
        if any(digest(target / n) != v for n, v in routing.items()):
            raise RuntimeError("Routing changed unexpectedly")
        if health is not None:
            health()
        print("IDEA_VISUALIZER_RELEASE_VERIFIED=1", flush=True)
        print("IDEA_VISUALIZER_ENTRYPOINT=" + main, flush=True)
        return backup
    except BaseException:
        for rel in reversed(installed):
            prior = backup / "original" / rel
            if prior.is_file():
                frontend.atomic_copy(prior, target / rel, prior.stat().st_mode & 0o777)
            # Retain newly added versioned assets for in-flight clients.
        print("IDEA_VISUALIZER_ROLLBACK_APPLIED=1", flush=True)
        raise

def main():
    sha = sys.argv[1]
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise RuntimeError("Invalid release SHA")
    remote = subprocess.check_output(["git", "ls-remote", "origin", "refs/heads/main"], cwd=str(frontend.REPO), universal_newlines=True).split()[0]
    if remote != sha:
        raise RuntimeError("Main advanced; refusing stale visualizer deployment")
    source = frontend.REPO / "visualizer/dist"
    live = frontend.LIVE / "ai-room-visualizer"
    frontend.health()
    with tempfile.TemporaryDirectory(prefix="visualizer-stage-", dir=str(frontend.ROOT)) as temp:
        stage = Path(temp)
        for src in sorted(source.rglob("*")):
            if src.is_symlink():
                raise RuntimeError("Unexpected source symlink")
            if not src.is_file():
                continue
            rel = src.relative_to(source)
            dst = stage / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            original = live / rel
            data = src.read_bytes()
            if data.startswith(b"version https://git-lfs.github.com/spec/v1"):
                match = re.fullmatch(rb"version https://git-lfs.github.com/spec/v1\r?\noid sha256:([0-9a-f]{64})\r?\nsize ([0-9]+)\r?\n?", data)
                if not match:
                    raise RuntimeError("Invalid LFS pointer: " + str(rel))
                oid, size = match.group(1).decode(), int(match.group(2))
                if original.is_symlink() or not original.is_file() or original.stat().st_size != size or digest(original) != oid:
                    raise RuntimeError("Missing verified LFS object: " + str(rel))
                shutil.copy2(str(original), str(dst))
                if digest(dst) != oid:
                    raise RuntimeError("LFS verification failed: " + str(rel))
            elif rel.as_posix() in ("models/manifest.json", "local-catalogue.json") and original.is_file() and not original.is_symlink() and json.loads(data.decode("utf-8")) == json.loads(original.read_text(encoding="utf-8")):
                # Preserve equivalent JSON bytes to avoid invalidating existing proxy caches.
                shutil.copy2(str(original), str(dst))
            else:
                shutil.copy2(str(src), str(dst))
        promote(stage, live, frontend.ROOT, sha, health=frontend.health)

if __name__ == "__main__":
    main()
