"""Merge the image manifest + real MLBB catalog into the site's data files.

    python tools/build_catalog.py --manifest <manifest.json> [--manifest <partial.json>]

Writes data/catalog.json (heroes, skins, palettes, availability) and leaves
data/availability.json alone if it already exists.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import time
import unicodedata

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CATALOG = r"C:\Users\Jhaim\OneDrive\Documents\MLBBSITE\src\data\mlbb-catalog.json"
R2CAT = r"C:\Users\Jhaim\AppData\Local\Temp\opencode\skinpreview\r2v3\catalog-v2.json"
ART_BASE = "assets/art"

ROLE_ORDER = ["assassin", "fighter", "mage", "marksman", "support", "tank"]
RARITY_LABEL = {
    "starlight": "Starlight",
    "collector": "Collector",
    "epic": "Epic",
    "supreme": "Supreme",
    "grand": "Grand",
    "exquisite": "Exquisite",
    "deluxe": "Deluxe",
    "exceptional": "Exceptional",
    "common": "Common",
    "elite": "Elite",
    "special": "Special",
    "legend": "Legend",
}
# premium rarities get priority for the homepage carousel
PREMIUM = ["legend", "collector", "supreme", "grand", "epic", "starlight", "exquisite"]
FALLBACK_PALETTE = {"base": "#07211f", "glow": "#116b5f", "accent": "#5fdcc8"}

# Published packs whose catalog entry lives under a different skin name.
PACK_SKIN_ALIAS = {
    "gh-moskov-all-star": "source-moskov-103111",   # source spells it "Wrymlord"
    "gh-balmond-collector-titans": "source-balmond-100211",  # pack title, not skin name
}
SKIN_NAME_FIX = {
    "source-moskov-103111": "Infernal Wyrmlord",
}


def norm(s):
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", "", s.lower())


def rarity(value):
    if not value:
        return None
    key = norm(value)
    return RARITY_LABEL.get(key, value)


def tier_key(value):
    if not value:
        return None
    return norm(value)


def role_key(role):
    key = norm(role)
    return key if key in ROLE_ORDER else key


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--feature-manifest")
    args = ap.parse_args()

    manifest = json.load(open(args.manifest, encoding="utf-8"))
    cat = json.load(open(CATALOG, encoding="utf-8"))
    r2 = json.load(open(R2CAT, encoding="utf-8"))
    palettes = manifest["images"]
    feature_palettes = {}
    if args.feature_manifest and os.path.exists(args.feature_manifest):
        feature_palettes = json.load(open(args.feature_manifest, encoding="utf-8")).get("images", {})

    # R2 published metadata, matched the same way as the image builder
    allskins = [(h["slug"], s) for h in cat["heroes"] for s in h["skins"]]
    by_id = {(hs, str(s.get("sourceId"))): s for hs, s in allskins}
    by_name = {(hs, norm(s["name"])): s for hs, s in allskins}
    r2meta = {}
    for h in r2["heroes"]:
        for s in h["skins"]:
            hit = None
            m = re.match(r"source-([a-z0-9-]+)-(\d+)$", s["id"])
            if m:
                hit = by_id.get((m.group(1), m.group(2)))
            if hit is None:
                hit = by_name.get((h["id"], norm(s["name"])))
            skin_slug = PACK_SKIN_ALIAS.get(s["id"], hit["slug"] if hit else s["id"])
            r2meta[s["id"]] = {
                "id": s["id"],
                "skin": skin_slug,
                "hero": h["id"],
                "name": s["name"],
                "rarity": rarity(s.get("rarity")),
                "publishedAt": s.get("publishedAt"),
                "size": (s.get("package") or {}).get("size"),
                "version": (s.get("package") or {}).get("version"),
            }

    by_skin = {}
    for meta in r2meta.values():
        by_skin[meta["skin"]] = meta

    heroes = []
    skins = []
    for h in cat["heroes"]:
        hpal = palettes.get(f"heroes/{h['slug']}") or FALLBACK_PALETTE
        has_hero_img = f"heroes/{h['slug']}" in palettes
        himg = f"{ART_BASE}/heroes/{h['slug']}.webp" if has_hero_img else None
        roles = [role_key(r) for r in (h.get("roles") or [])]
        roles = [r for r in roles if r]
        hero_skin_ids = []

        for s in h["skins"]:
            sid = s["slug"]
            meta = by_skin.get(sid)
            spal = palettes.get(f"skins/{sid}") or hpal
            has_skin_img = f"skins/{sid}" in palettes
            simg = f"{ART_BASE}/skins/{sid}.webp" if has_skin_img else himg
            label = rarity(s.get("rarity"))
            skin = {
                "id": sid,
                "hero": h["slug"],
                "heroName": h["name"],
                "role": roles[0] if roles else None,
                "name": SKIN_NAME_FIX.get(sid, s["name"]),
                "rarity": label,
                "tier": tier_key(label),
                "release": s.get("releaseDate"),
                "img": simg,
                "pal": spal,
                "pub": bool(meta),
                "r2": meta["id"] if meta else None,
                "size": meta["size"] if meta else None,
                "version": meta["version"] if meta else None,
                "publishedAt": meta["publishedAt"] if meta else None,
                "feature": f"{ART_BASE}/featured/{sid}.webp" if f"featured/{sid}" in feature_palettes else None,
            }
            skins.append(skin)
            hero_skin_ids.append(sid)

        heroes.append({
            "id": h["slug"],
            "name": h["name"],
            "title": h.get("title"),
            "roles": roles,
            "role": roles[0].capitalize() if roles else "Hero",
            "spec": (h.get("specialties") or [])[:2],
            "img": himg,
            "pal": hpal,
            "skins": hero_skin_ids,
        })

    # published extras that the source catalog does not contain
    heroes_by_id = {h["id"]: h for h in heroes}
    known = {s["id"] for s in skins}
    for meta in r2meta.values():
        if meta["skin"] in known:
            continue
        h = heroes_by_id.get(meta["hero"])
        if not h:
            continue
        spal = palettes.get(f"skins/{meta['id']}") or h["pal"]
        has_img = f"skins/{meta['id']}" in palettes
        simg = f"{ART_BASE}/skins/{meta['id']}.webp" if has_img else h["img"]
        skins.append({
            "id": meta["id"], "hero": meta["hero"], "heroName": h["name"],
            "role": h["roles"][0] if h["roles"] else None,
            "name": meta["name"], "rarity": meta["rarity"], "tier": tier_key(meta["rarity"]),
            "release": None, "img": simg, "pal": spal, "pub": True,
            "r2": meta["id"], "size": meta["size"], "version": meta["version"],
            "publishedAt": meta["publishedAt"], "extra": True,
        })
        h["skins"].append(meta["id"])

    published = {s["id"] for s in skins if s["pub"]}
    for h in heroes:
        if not h["img"]:
            first = next((s for s in skins if s["hero"] == h["id"] and s["img"]), None)
            if first:
                h["img"] = first["img"]
                h["pal"] = first["pal"]
    for s in skins:
        if not s["img"]:
            h = heroes_by_id.get(s["hero"])
            if h:
                s["img"] = h["img"]
                s["pal"] = h["pal"]
    for h in heroes:
        h["skinCount"] = len(h["skins"])
        h["pubCount"] = sum(1 for sid in h["skins"] if sid in published)
        h.pop("skins", None)

    skins.sort(key=lambda s: (s.get("release") or "0000-00-00", s.get("publishedAt") or ""), reverse=True)
    heroes.sort(key=lambda h: (-h["pubCount"], -h["skinCount"], h["name"]))

    # Featured carousel: newest published skins, premium rarity first, 3 heroes.
    def premium_index(s):
        tier = s.get("tier") or "zzz"
        return PREMIUM.index(tier) if tier in PREMIUM else len(PREMIUM)

    # Prefer the big 960x1560 carousel art when it was built.
    featured = [key.split("/", 1)[1] for key in feature_palettes if key.startswith("featured/")]
    published_skins = [s for s in skins if s["pub"] and s.get("img")]
    seen_heroes = {next((s["hero"] for s in skins if s["id"] == fid), None) for fid in featured}
    for pick in sorted(published_skins, key=lambda s: (premium_index(s), s.get("release") or "", s.get("publishedAt") or "")):
        if len(featured) == 3:
            break
        if pick["hero"] in seen_heroes or pick["id"] in featured:
            continue
        featured.append(pick["id"])
        seen_heroes.add(pick["hero"])

    counts = {
        "heroes": len(heroes),
        "skins": len(skins),
        "published": len(published),
        "images": len(palettes),
        "rarities": len({s["tier"] for s in skins if s["tier"]}),
    }
    role_counts = {}
    for h in heroes:
        for r in h["roles"]:
            role_counts[r] = role_counts.get(r, 0) + 1
    tier_counts = {}
    for s in skins:
        if s["tier"]:
            tier_counts[s["tier"]] = tier_counts.get(s["tier"], 0) + 1

    asset_date = time.strftime("%Y-%m-%d", time.gmtime())
    out = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "assetBase": ART_BASE,
        "assetDate": asset_date,
        "counts": counts,
        "roleCounts": role_counts,
        "tierCounts": tier_counts,
        "featured": featured,
        "heroes": heroes,
        "skins": skins,
    }

    os.makedirs(os.path.join(ROOT, "data"), exist_ok=True)
    path = os.path.join(ROOT, "data", "catalog.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, separators=(",", ":"))
    avail = os.path.join(ROOT, "data", "availability.json")
    if not os.path.exists(avail):
        with open(avail, "w", encoding="utf-8") as fh:
            json.dump({"downloadsEnabled": False, "overrides": {}}, fh, indent=2)
    missing = [s["id"] for s in skins if f"skins/{s['id']}" not in palettes and f"heroes/{s['hero']}" not in palettes]
    print(f"wrote {path}: {len(heroes)} heroes, {len(skins)} skins, {len(published)} published")
    print(f"images: {len(palettes)} | featured: {featured} | missing art: {len(missing)}")
    print(f"size: {os.path.getsize(path) / 1024:.0f} KB")


if __name__ == "__main__":
    main()
