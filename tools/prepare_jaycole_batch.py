"""Stage Jaycole site packages as a zero-copy JayScript batch upload folder.

Reads the Jaycole SQLite catalog, matches published skins to the JayScript
catalog by id or normalized hero + name, and creates a folder with:

  files/<catalog-id-or-custom-id>.3105   hard links to the Jaycole packages
  batch.json                             manifest understood by batch_service

ZIP files are not stored: batch_service builds each stored ZIP from its 3105
while uploading. Hard links use no extra disk space, so put the output folder
on the same drive as the Jaycole packages (C: by default).

Example:
    python tools/prepare_jaycole_batch.py
    python tools/prepare_jaycole_batch.py --include-linked
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sqlite3
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import batch_service  # noqa: E402

ROOT = batch_service.ROOT
DEFAULT_SQLITE = Path(r"C:\Users\Jhaim\jaycole-data\jaycole.sqlite")
DEFAULT_OUT = Path(r"C:\Users\Jhaim\jaycole-import-batch")
MARKER = ".jaycole-import-batch.json"


def norm_text(value: str | None) -> str:
    text = (value or "").lower().replace("&", " and ")
    text = unicodedata.normalize("NFKD", text)
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    return re.sub(r"[^a-z0-9]+", " ", text).strip()


def load_catalog():
    catalog = batch_service._load_catalog()
    skins = catalog.get("skins") or []
    by_id = {skin.get("id"): skin for skin in skins if skin.get("id")}
    by_r2: dict[str, list[dict]] = {}
    for skin in skins:
        if skin.get("r2"):
            by_r2.setdefault(str(skin["r2"]), []).append(skin)
    by_pair: dict[tuple[str, str], list[dict]] = {}
    for skin in skins:
        key = (norm_text(skin.get("heroName")), norm_text(skin.get("name")))
        by_pair.setdefault(key, []).append(skin)
    hero_by_key: dict[str, dict] = {}
    for hero in catalog.get("heroes") or []:
        if not isinstance(hero, dict):
            continue
        for key in (hero.get("id"), hero.get("name")):
            normalized = norm_text(key)
            if normalized:
                hero_by_key.setdefault(normalized, hero)
    return catalog, by_id, by_r2, by_pair, hero_by_key


def match_row(row: dict, by_id: dict, by_r2: dict, by_pair: dict):
    if row["id"] in by_id:
        return by_id[row["id"]], "id"
    r2_matches = by_r2.get(str(row["id"]), [])
    if len(r2_matches) == 1:
        return r2_matches[0], "r2"
    if len(r2_matches) > 1:
        raise SystemExit(
            f"Ambiguous catalog r2 match for {row['id']} ({row['hero_name']} - {row['name']}): "
            + ", ".join(str(item.get("id")) for item in r2_matches)
        )
    matches = by_pair.get((norm_text(row["hero_name"]), norm_text(row["name"])), [])
    if len(matches) == 1:
        return matches[0], "hero+name"
    if len(matches) > 1:
        raise SystemExit(
            f"Ambiguous catalog match for {row['id']} ({row['hero_name']} - {row['name']}): "
            + ", ".join(str(item.get("id")) for item in matches)
        )
    return None, "custom"


def unique_slug(base: str, taken: set[str]) -> str:
    base = batch_service.slugify(base, 48) or "skin"
    slug = base
    number = 2
    while slug in taken:
        slug = f"{base}-{number}"
        number += 1
    taken.add(slug)
    return slug


def stage(sqlite_path: Path, out_dir: Path, include_unpublished: bool, include_linked: bool, force: bool):
    if not sqlite_path.is_file():
        raise SystemExit(f"Jaycole database not found: {sqlite_path}")

    catalog, by_id, by_r2, by_pair, hero_by_key = load_catalog()
    live_links = set()
    try:
        custom = json.loads((ROOT / "data" / "custom-skins.json").read_text(encoding="utf-8"))
        live_links = {str(key) for key in (custom.get("links") or {})}
    except Exception:
        live_links = set()

    con = sqlite3.connect(str(sqlite_path))
    con.row_factory = sqlite3.Row
    rows = [
        dict(row)
        for row in con.execute(
            "SELECT id, hero_name, name, rarity, status, deleted_at, package_path, package_size, published_at "
            "FROM skins ORDER BY hero_name COLLATE NOCASE, name COLLATE NOCASE"
        )
    ]
    con.close()

    published = [row for row in rows if row["status"] == "PUBLISHED" and not row["deleted_at"]]
    unpublished = [row for row in rows if not (row["status"] == "PUBLISHED" and not row["deleted_at"])]
    selected_rows = list(published)
    if include_unpublished:
        selected_rows.extend(unpublished)

    out_dir = out_dir.resolve()
    marker_path = out_dir / MARKER
    if out_dir.exists():
        if any(out_dir.iterdir()):
            if not (marker_path.is_file() or force):
                raise SystemExit(
                    f"Output folder is not empty and was not created by this tool: {out_dir}\n"
                    "Choose another --out folder or pass --force to replace it."
                )
    out_dir.mkdir(parents=True, exist_ok=True)
    files_dir = out_dir / "files"
    if files_dir.exists():
        shutil.rmtree(files_dir)
    files_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = out_dir / "batch.json"
    if manifest_path.exists():
        manifest_path.unlink()

    data_dir = sqlite_path.parent
    taken_targets: set[str] = set()
    taken_slugs: set[str] = set()
    entries = []
    skipped_linked: list[str] = []
    skipped_duplicate: list[str] = []
    skipped_unpublished = 0 if include_unpublished else len(unpublished)
    custom_entries = []
    total_bytes = 0
    copied_mode = False

    for row in selected_rows:
        is_published = row["status"] == "PUBLISHED" and not row["deleted_at"]
        target, how = match_row(row, by_id, by_r2, by_pair)
        if target is not None:
            target_id = str(target["id"])
            if target_id in live_links and not include_linked:
                skipped_linked.append(f"{target_id} ({target.get('heroName')} - {target.get('name')})")
                continue
            if target_id in taken_targets:
                skipped_duplicate.append(f"{row['id']} -> {target_id}")
                continue
            hero_name = target.get("heroName") or row["hero_name"]
            name = target.get("name") or row["name"]
            slug = unique_slug(f"{hero_name}-{name}", taken_slugs)
            kind = "existing"
            target_id_value = target_id
            hero_id = None
            rarity = None
        else:
            if not is_published and not include_unpublished:
                continue
            hero = hero_by_key.get(norm_text(row["hero_name"]))
            if hero is None:
                print(f"WARNING: skipping {row['id']}: no catalog hero for {row['hero_name']!r}", file=sys.stderr)
                continue
            name = str(row["name"] or "").strip()
            if not name:
                print(f"WARNING: skipping {row['id']}: empty skin name", file=sys.stderr)
                continue
            rarity = str(row.get("rarity") or "Skin").strip() or "Skin"
            slug = unique_slug(f"{hero.get('name') or hero.get('id')}-{name}", taken_slugs)
            kind = "custom"
            target_id_value = None
            hero_id = hero.get("id")
            custom_entries.append((row["id"], hero.get("name"), name))

        package_rel = str(row.get("package_path") or "").strip()
        source = (data_dir / package_rel).resolve()
        try:
            source.relative_to(data_dir.resolve())
        except ValueError:
            raise SystemExit(f"Package path escapes Jaycole data folder: {row['id']} -> {package_rel}")
        if not source.is_file():
            raise SystemExit(f"Missing package file for {row['id']}: {source}")

        file_id = target_id_value or f"custom-{slug}"
        dest = files_dir / f"{file_id}.3105"
        if dest.exists():
            dest.unlink()
        try:
            os.link(source, dest)
        except OSError as exc:
            if not copied_mode:
                print(f"Hard links unavailable on {out_dir.anchor} ({exc}); copying packages to the output folder...")
                copied_mode = True
            try:
                shutil.copy2(source, dest)
            except OSError as copy_exc:
                raise SystemExit(f"Could not stage {row['id']}: {copy_exc}") from None

        total_bytes += int(row.get("package_size") or source.stat().st_size)
        item = {
            "slug": slug,
            "autoZip": True,
            "3105": f"files/{dest.name}",
        }
        if kind == "existing":
            item = {"id": target_id_value, **item}
            taken_targets.add(target_id_value)
        else:
            item = {"hero": hero_id, "name": name, "rarity": rarity, **item}
        entries.append(item)

    manifest = {
        "source": "jaycole-site",
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "jaycoleDatabase": str(sqlite_path),
        "skins": entries,
    }
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    marker_path.write_text(
        json.dumps(
            {
                "bank": "jaycole-import-batch",
                "generatedAt": manifest["generatedAt"],
                "count": len(entries),
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    existing_count = sum(1 for item in entries if "id" in item)
    print(f"Jaycole rows: {len(rows)} total, {len(published)} published live, {len(unpublished)} unpublished/deleted")
    print(f"Staged: {len(entries)} skins ({existing_count} catalog, {len(custom_entries)} new custom)")
    if copied_mode:
        print(f"Package bytes copied: {total_bytes / (1024 ** 3):.2f} GB (output folder is on a different drive/filesystem)")
    else:
        print(f"Package bytes linked: {total_bytes / (1024 ** 3):.2f} GB (zero extra disk space via hard links)")
    print(f"Output folder: {out_dir}")
    if custom_entries:
        print("Custom entries: " + "; ".join(f"{hid} / {name} [{jid}]" for jid, hid, name in custom_entries))
    if skipped_linked:
        print(f"Skipped {len(skipped_linked)} already live on JayScript (use --include-linked to include):")
        for item in skipped_linked:
            print("  -", item)
    if skipped_unpublished:
        print(f"Skipped {skipped_unpublished} Jaycole-unpublished rows (use --include-unpublished to include)")
    if skipped_duplicate:
        print(f"Skipped {len(skipped_duplicate)} duplicate catalog targets:")
        for item in skipped_duplicate[:10]:
            print("  -", item)
        if len(skipped_duplicate) > 10:
            print(f"  ... and {len(skipped_duplicate) - 10} more")
    print("Next: open JayScript Admin > Batch upload, scan this folder, and start the upload.")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--sqlite", type=Path, default=DEFAULT_SQLITE, help="Path to jaycole.sqlite")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Output batch folder on the same drive")
    parser.add_argument("--include-linked", action="store_true", help="Also stage skins that already have JayScript links")
    parser.add_argument("--include-unpublished", action="store_true", help="Also stage Jaycole unpublished/deleted packages")
    parser.add_argument("--force", action="store_true", help="Allow replacing a non-empty folder not created by this tool")
    args = parser.parse_args()
    stage(args.sqlite, args.out, args.include_unpublished, args.include_linked, args.force)


if __name__ == "__main__":
    main()
