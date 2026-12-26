"""Build the private cloud-download manifest from the local Jaycole packages.

Reads the local Jaycole SQLite catalog and package files, maps each published
skin to its JayScript catalog id, verifies the local package hash, computes
CRC32 + size for `.3105` integrity checks, records the matching prebuilt asset
ZIP key, and writes:

    cloudflare/jayscript-downloads/manifest.json

This tool only reads local files. It never reads or writes R2, and it does not
touch the existing Jaycole Worker or bucket. The asset ZIPs themselves are
built and uploaded by tools/build_cloud_zips.py.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import sys
import zlib
from datetime import datetime, timezone
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import cloud_downloads  # noqa: E402
import prepare_jaycole_batch as prep  # noqa: E402

ROOT = cloud_downloads.ROOT
DEFAULT_SQLITE = prep.DEFAULT_SQLITE
DEFAULT_OUT = cloud_downloads.MANIFEST_FILE


def iter_crc_sha(path: Path, chunk_size: int = 4 * 1024 * 1024):
    crc = 0
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(chunk_size)
            if not chunk:
                break
            size += len(chunk)
            crc = zlib.crc32(chunk, crc)
            digest.update(chunk)
    return size, crc & 0xFFFFFFFF, digest.hexdigest()


def build(sqlite_path: Path, out_path: Path, *, verify_sha: bool = True) -> dict:
    if not sqlite_path.is_file():
        raise SystemExit(f"Jaycole database not found: {sqlite_path}")

    catalog, by_id, by_r2, by_pair, _hero_by_key = prep.load_catalog()
    data_dir = sqlite_path.parent

    con = sqlite3.connect(str(sqlite_path))
    con.row_factory = sqlite3.Row
    rows = [
        dict(row)
        for row in con.execute(
            "SELECT id, hero_name, name, rarity, status, deleted_at, package_path, "
            "package_size, package_sha256, published_at FROM skins "
            "WHERE status = 'PUBLISHED' AND deleted_at IS NULL "
            "ORDER BY hero_name COLLATE NOCASE, name COLLATE NOCASE"
        )
    ]
    con.close()
    if not rows:
        raise SystemExit("No published skins found in the Jaycole database")

    taken_slugs: set[str] = set()
    items: dict[str, dict] = {}
    warnings: list[str] = []
    total_size = 0
    last_report = 0

    for row in rows:
        target, how = prep.match_row(row, by_id, by_r2, by_pair)
        if target is None:
            warnings.append(
                f"Skipping {row['id']} ({row['hero_name']} - {row['name']}): no catalog skin match"
            )
            continue
        skin_id = str(target["id"])
        if skin_id in items:
            raise SystemExit(f"Duplicate catalog target {skin_id} from Jaycole row {row['id']}")

        package_rel = str(row.get("package_path") or "").strip()
        source = (data_dir / package_rel).resolve()
        try:
            source.relative_to(data_dir.resolve())
        except ValueError:
            raise SystemExit(f"Package path escapes Jaycole data folder: {row['id']} -> {package_rel}")
        if not source.is_file():
            raise SystemExit(f"Missing package file for {row['id']}: {source}")

        size, crc, sha = iter_crc_sha(source)
        expected_size = row.get("package_size")
        if expected_size is not None and int(expected_size) != size:
            raise SystemExit(
                f"Size mismatch for {row['id']}: database={expected_size} file={size}"
            )
        expected_sha = str(row.get("package_sha256") or "").strip().lower()
        if verify_sha and expected_sha and expected_sha != sha:
            raise SystemExit(f"SHA-256 mismatch for {row['id']}: local package changed")

        hero_name = target.get("heroName") or row["hero_name"]
        name = target.get("name") or row["name"]
        slug = prep.unique_slug(f"{hero_name}-{name}", taken_slugs)
        key = f"v2/skin/{row['id']}.3105"
        items[skin_id] = {
            "key": key,
            "size": size,
            "crc32": crc,
            "sha256": sha,
            "zipName": f"{slug}.zip",
            "zipKey": f"v1/zip/{row['id']}.zip",
            "v3105Name": f"{slug}.3105",
            "matchedBy": how,
            "sourceRow": row["id"],
        }
        total_size += size

        if size - last_report > 500 * 1024 * 1024:
            last_report = size
        # Progress is intentionally quiet so the command stays easy to parse.

    manifest = {
        "version": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "count": len(items),
        "totalBytes": total_size,
        "items": dict(sorted(items.items())),
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return {
        "ok": True,
        "count": len(items),
        "totalBytes": total_size,
        "warnings": warnings,
        "manifest": str(out_path),
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sqlite", type=Path, default=DEFAULT_SQLITE)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--no-sha-check", action="store_true", help="Skip verifying stored SHA-256 hashes")
    args = parser.parse_args(argv)
    result = build(args.sqlite, args.out, verify_sha=not args.no_sha_check)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
