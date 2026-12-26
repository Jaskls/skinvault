"""Build and upload real asset ZIPs for the private download Worker.

Each published `.3105` package is decrypted locally, its `project.rules[]`
files are extracted under the game asset tree (`Art/`, `Audio/`, `UI/`, ...)
without the `Documents/dragon2017/assets/` container prefix, and the result is
written as a normal deflate ZIP. The ZIP is uploaded to the isolated
`jayscript-zips` R2 bucket under `v1/zip/<sourceRow>.zip` so the existing
`jayscript-downloads` Worker can stream it for `.zip` signed gate URLs.

This tool only reads the local Jaycole database/packages. It never touches
`jaycole-skins` or `jayscript-extra`, and it never writes secrets or signed
URLs to public site data.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import plistlib
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import cloud_downloads  # noqa: E402
import prepare_jaycole_batch as prep  # noqa: E402

ROOT = cloud_downloads.ROOT
DEFAULT_SQLITE = prep.DEFAULT_SQLITE
DEFAULT_MANIFEST = cloud_downloads.MANIFEST_FILE
DEFAULT_BUCKET = "jayscript-zips"
DEFAULT_STATE = cloud_downloads.LOCAL_DIR / "cloud-zips-state.json"
MAGIC = b"3105PATCH\x00"
PREFIX = "Documents/dragon2017/assets/"
ZIP_DATE = (2026, 1, 1, 0, 0, 0)


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _sha256_file(path: Path, chunk_size: int = 4 * 1024 * 1024) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(chunk_size)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _load_state(path: Path) -> dict:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"version": 1, "bucket": DEFAULT_BUCKET, "items": {}}
    except Exception as exc:
        raise SystemExit(f"Cloud ZIP state is unreadable: {exc}") from None
    if not isinstance(payload, dict):
        return {"version": 1, "bucket": DEFAULT_BUCKET, "items": {}}
    if not isinstance(payload.get("items"), dict):
        payload["items"] = {}
    payload.setdefault("version", 1)
    payload.setdefault("bucket", DEFAULT_BUCKET)
    return payload


def _save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _decrypt_project(raw: bytes, password: str) -> dict:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    if not raw.startswith(MAGIC):
        raise ValueError("File is not a 3105PATCH package")
    env = plistlib.loads(raw[len(MAGIC):])

    def decrypt_payload(key: bytes) -> bytes:
        blob = env.get("encryptedPayload")
        if not isinstance(blob, (bytes, bytearray)) or len(blob) < 12 + 16:
            raise ValueError("Package is missing encryptedPayload")
        aad = f"3105PATCH/v{env['schemaVersion']}/payload/{env['packageID']}".encode("utf-8")
        return AESGCM(key).decrypt(bytes(blob[:12]), bytes(blob[12:]), aad)

    if env.get("isPasswordProtected"):
        if not password:
            raise ValueError("Package is password protected but no password is stored")
        salt = bytes(env.get("kdfSalt") or b"")
        iterations = int(env.get("kdfIterations") or 0)
        if not salt or iterations <= 0:
            raise ValueError("Package has invalid KDF parameters")
        kek = hashlib.pbkdf2_hmac(
            "sha256",
            password.encode("utf-8"),
            salt,
            iterations,
            32,
        )
        wrapped = bytes(env.get("wrappedContentKey") or b"")
        if len(wrapped) < 12 + 16:
            raise ValueError("Package is missing wrappedContentKey")
        key_aad = f"3105PATCH/v{env['keyAADVersion']}/key/{env['packageID']}".encode("utf-8")
        key = AESGCM(kek).decrypt(wrapped[:12], wrapped[12:], key_aad)
        plain = decrypt_payload(key)
    elif env.get("publicContentKey") and env.get("encryptedPayload"):
        plain = decrypt_payload(bytes(env["publicContentKey"]))
    else:
        plain = raw[len(MAGIC):]

    root = plistlib.loads(plain)
    if not isinstance(root, dict):
        raise ValueError("Decoded package root is not a dictionary")
    project = root.get("project") if isinstance(root.get("project"), dict) else root
    if not isinstance(project, dict):
        raise ValueError("Decoded package has no project dictionary")
    return project


def _safe_entry_name(relative_path: str) -> str | None:
    rel = str(relative_path or "").replace("\\", "/")
    if not rel.startswith(PREFIX):
        return None
    name = rel[len(PREFIX):]
    if not name or name.startswith("/") or name.endswith("/"):
        raise ValueError(f"Unsafe asset path: {relative_path!r}")
    parts = name.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError(f"Unsafe asset path: {relative_path!r}")
    if any(ord(ch) < 32 for ch in name):
        raise ValueError(f"Unsafe asset path: {relative_path!r}")
    return name


def _extract_entries(project: dict) -> tuple[list[tuple[str, bytes]], list[str]]:
    rules = project.get("rules")
    if not isinstance(rules, list) or not rules:
        raise ValueError("Package has no project rules")
    entries: list[tuple[str, bytes]] = []
    skipped: list[str] = []
    seen: set[str] = set()
    for rule in rules:
        if not isinstance(rule, dict):
            continue
        rel = rule.get("relativePath")
        if not isinstance(rel, str) or not rel:
            continue
        name = _safe_entry_name(rel)
        if name is None:
            skipped.append(rel)
            continue
        if name in seen:
            raise ValueError(f"Duplicate asset path in package: {name}")
        data = rule.get("replacementData")
        if not isinstance(data, (bytes, bytearray)):
            raise ValueError(f"Rule has non-bytes replacementData: {name}")
        seen.add(name)
        entries.append((name, bytes(data)))
    if not entries:
        raise ValueError("Package has no files under the game asset root")
    entries.sort(key=lambda pair: pair[0])
    return entries, skipped


def _write_zip(destination: Path, entries: list[tuple[str, bytes]]) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.unlink(missing_ok=True)
    try:
        with zipfile.ZipFile(
            destination,
            "w",
            compression=zipfile.ZIP_DEFLATED,
            compresslevel=6,
            allowZip64=True,
        ) as archive:
            for name, data in entries:
                info = zipfile.ZipInfo(name, date_time=ZIP_DATE)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.create_system = 3
                info.external_attr = (0o100644 & 0xFFFF) << 16
                archive.writestr(info, data)
        with zipfile.ZipFile(destination) as archive:
            bad = archive.testzip()
            if bad is not None:
                raise ValueError(f"ZIP CRC check failed for {bad}")
            if len(archive.infolist()) != len(entries):
                raise ValueError("ZIP entry count mismatch")
    except Exception:
        destination.unlink(missing_ok=True)
        raise


def _wrangler_command() -> list[str]:
    node = shutil.which("node") or "node"
    candidates = [
        os.environ.get("WRANGLER_JS"),
        str(Path(os.environ.get("APPDATA", "")) / "npm" / "node_modules" / "wrangler" / "bin" / "wrangler.js"),
    ]
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return [node, candidate]
    return ["npx", "--yes", "wrangler@4"]


def _upload_zip(zip_path: Path, bucket: str, key: str, *, direct: bool, timeout: int = 1800) -> None:
    command = [
        *_wrangler_command(),
        "r2",
        "object",
        "put",
        f"{bucket}/{key}",
        "--file",
        str(zip_path),
        "--remote",
        "--content-type",
        "application/zip",
    ]
    env = os.environ.copy()
    env["WRANGLER_HIDE_BANNER"] = "true"
    if direct:
        for name in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
            env.pop(name, None)
    result = subprocess.run(
        command,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        timeout=timeout,
    )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()
        raise RuntimeError(f"wrangler upload failed: {detail[-600:]}")


def build_zips(
    sqlite_path: Path,
    manifest_path: Path,
    *,
    bucket: str = DEFAULT_BUCKET,
    state_path: Path = DEFAULT_STATE,
    only: set[str] | None = None,
    limit: int = 0,
    upload: bool = True,
    force: bool = False,
    direct: bool = False,
    out_dir: Path | None = None,
    work_dir: Path | None = None,
) -> dict:
    if not sqlite_path.is_file():
        raise SystemExit(f"Jaycole database not found: {sqlite_path}")
    manifest = cloud_downloads.load_manifest(manifest_path)
    items = manifest.get("items") or {}
    data_dir = sqlite_path.parent
    state = _load_state(state_path)
    if state.get("bucket") != bucket:
        state["bucket"] = bucket
        state["items"] = {}
    state_items = state.setdefault("items", {})

    con = sqlite3.connect(f"file:{sqlite_path.as_posix()}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row

    selected: list[tuple[str, dict]] = []
    for skin_id in sorted(items):
        if only and skin_id not in only:
            continue
        selected.append((skin_id, items[skin_id]))
    if limit > 0:
        selected = selected[:limit]

    temp_context = None
    if out_dir is None:
        base_work = work_dir if work_dir is not None else Path(tempfile.gettempdir()) / "jayscript-zips-work"
        base_work.mkdir(parents=True, exist_ok=True)
        temp_context = tempfile.TemporaryDirectory(prefix="zip-", dir=str(base_work))
        build_dir = Path(temp_context.name)
    else:
        out_dir.mkdir(parents=True, exist_ok=True)
        build_dir = out_dir

    summary = {
        "ok": True,
        "selected": len(selected),
        "built": 0,
        "uploaded": 0,
        "skipped": 0,
        "failed": 0,
        "warnings": [],
    }

    try:
        for index, (skin_id, item) in enumerate(selected, 1):
            source_row = str(item.get("sourceRow") or "")
            zip_key = str(item.get("zipKey") or "").strip() or f"v1/zip/{source_row}.zip"
            existing = state_items.get(skin_id)
            if (
                upload
                and not force
                and isinstance(existing, dict)
                and existing.get("uploaded")
                and existing.get("zipKey") == zip_key
                and existing.get("packageSha256") == item.get("sha256")
            ):
                summary["skipped"] += 1
                print(
                    f"[{index}/{len(selected)}] skip {skin_id} (already uploaded {zip_key})",
                    flush=True,
                )
                continue

            row = con.execute(
                "SELECT id, package_path, package_password FROM skins WHERE id = ?",
                (source_row,),
            ).fetchone()
            if row is None:
                raise SystemExit(f"Missing Jaycole row for {skin_id} -> {source_row}")
            package_rel = str(row["package_path"] or "").strip()
            package_path = (data_dir / package_rel).resolve()
            try:
                package_path.relative_to(data_dir.resolve())
            except ValueError:
                raise SystemExit(f"Package path escapes data folder: {skin_id} -> {package_rel}")
            if not package_path.is_file():
                raise SystemExit(f"Missing local package for {skin_id}: {package_path}")

            started = time.time()
            raw = package_path.read_bytes()
            expected_size = item.get("size")
            if expected_size is not None and len(raw) != int(expected_size):
                raise SystemExit(
                    f"Package size mismatch for {skin_id}: manifest={expected_size} file={len(raw)}"
                )
            expected_sha = str(item.get("sha256") or "").strip().lower()
            if expected_sha:
                actual_sha = hashlib.sha256(raw).hexdigest()
                if actual_sha != expected_sha:
                    raise SystemExit(
                        f"Package SHA-256 mismatch for {skin_id}: local package changed"
                    )

            password = str(row["package_password"] or "")
            project = _decrypt_project(raw, password)
            del raw
            entries, skipped_rules = _extract_entries(project)
            del project
            if skipped_rules:
                warning = (
                    f"{skin_id}: skipped {len(skipped_rules)} non-asset rule(s): "
                    + ", ".join(skipped_rules[:3])
                )
                summary["warnings"].append(warning)
                print(f"  warning: {warning}", flush=True)

            zip_name = str(item.get("zipName") or f"{source_row}.zip")
            zip_path = build_dir / zip_name
            _write_zip(zip_path, entries)
            zip_size = zip_path.stat().st_size
            zip_sha = _sha256_file(zip_path)
            summary["built"] += 1

            uploaded = False
            if upload:
                _upload_zip(zip_path, bucket, zip_key, direct=direct)
                uploaded = True
                summary["uploaded"] += 1
                state_items[skin_id] = {
                    "zipKey": zip_key,
                    "zipName": zip_name,
                    "sourceRow": source_row,
                    "packageSha256": item.get("sha256"),
                    "zipSize": zip_size,
                    "zipSha256": zip_sha,
                    "entries": len(entries),
                    "uploaded": True,
                    "uploadedAt": _utc_now(),
                }
                _save_state(state_path, state)

            elapsed = time.time() - started
            action = "uploaded" if uploaded else "built"
            print(
                f"[{index}/{len(selected)}] {action} {skin_id} -> {zip_key} "
                f"({len(entries)} files, {zip_size:,} bytes, {elapsed:.1f}s)",
                flush=True,
            )
            if out_dir is None:
                zip_path.unlink(missing_ok=True)
        return summary
    finally:
        con.close()
        if temp_context is not None:
            temp_context.cleanup()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sqlite", type=Path, default=DEFAULT_SQLITE)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--bucket", default=DEFAULT_BUCKET)
    parser.add_argument("--state", type=Path, default=DEFAULT_STATE)
    parser.add_argument("--skin-id", action="append", default=[])
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--no-upload", action="store_true", help="Write ZIPs locally without uploading")
    parser.add_argument("--force", action="store_true", help="Rebuild/upload even if state says done")
    parser.add_argument("--direct", action="store_true", help="Bypass HTTP(S)_PROXY for faster direct upload")
    parser.add_argument("--out-dir", type=Path, default=None, help="Keep generated ZIPs in this folder")
    parser.add_argument("--work-dir", type=Path, default=None, help="Temporary work folder parent")
    args = parser.parse_args(argv)

    only = {str(value).strip() for value in args.skin_id if str(value).strip()} or None
    result = build_zips(
        args.sqlite,
        args.manifest,
        bucket=args.bucket,
        state_path=args.state,
        only=only,
        limit=max(0, int(args.limit)),
        upload=not args.no_upload,
        force=bool(args.force),
        direct=bool(args.direct),
        out_dir=args.out_dir,
        work_dir=args.work_dir,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
