# SkinVault — MLBB Skin Library

A fast, dependency-free homepage for browsing Mobile Legends: Bang Bang skins, with real hero portraits, real skin splashes, per-image color theming, and admin-controlled publishing.

**Live:** https://jaskls.github.io/skinvault/

## What's inside

- **133 heroes / 1,096 skins** from the real MLBB catalog, sorted newest first
- **164 published skins**; everything else shows **Not available** with no download button
- Featured carousel built from the newest published premium skins, with 960×1560 artwork
- Role filters for heroes, rarity filters for skins, hero-only skin view
- Instant search across the whole catalog
- Per-card palettes sampled from each image, so glows, gradients and badges match the art
- Favorites, light/dark theme, scroll reveal, sticky header, toasts, reduced-motion support
- Local **skin manager** (`admin.html`) for publishing, custom uploads, and download links

## Structure

```
index.html                 # Homepage
admin.html                 # Local skin manager (noindex, not linked from the site)
data/catalog.json          # Generated catalog: heroes, skins, palettes, pack metadata
data/availability.json     # Publish overrides
data/custom-skins.json     # Manually added skins + download links
assets/art/                # Local artwork: heroes/, skins/, featured/, custom/
assets/css/style.css       # Design tokens + components
assets/css/admin.css       # Admin page layout
assets/js/main.js          # Rendering, filters, search, favorites, carousel
assets/js/admin.js         # Publish toggles, add-skin form, link editor
tools/build_catalog.py     # Rebuild data/catalog.json from catalog + image manifest
```

All artwork is bundled locally in `assets/art`: `heroes/<slug>.webp`,
`skins/<skin-id>.webp`, `featured/<skin-id>.webp` — 480×780 cards and 960×1560
carousel art. No cloud bucket is needed at runtime.

## Adding a skin

1. Open `admin.html` through a local server (see below).
2. Press **Add skin**, pick the hero, name, rarity and release.
3. Upload a cover image (or paste an image URL) and either paste a download
   link or upload the skin pack file.
4. Press **Save library** — `data/custom-skins.json` is written (or downloaded
   when no folder is connected). Commit and push.

**Connect folder** lets the admin write `assets/art/custom/*`, `assets/packs/*`,
and the JSON files straight into the project folder using the File System
Access API (Chrome/Edge). Without it, JSON is downloaded and uploaded cover
images are embedded as data URLs.

## Publishing a skin

1. Open `admin.html` and flip a skin's switch on/off.
2. Press **Save library** to write `data/availability.json` (and
   `data/custom-skins.json`).
3. Commit and push.

A published skin with a file link gets a real **Get / Download** link. A
published skin without a file shows a button that explains no file is linked
yet. `downloadsEnabled` stays `false` in the manifest; download behavior is
driven per-skin by the links in `data/custom-skins.json`.

The admin page is static and has no login; it only writes local files or
downloads JSON, so it is safe to ship, but it is intentionally unlinked and
marked `noindex`.

## Run locally

```bash
python -m http.server 4173
```

Open `http://127.0.0.1:4173/` (homepage) and
`http://127.0.0.1:4173/admin.html` (skin manager). A server is required
because the catalog is fetched with JavaScript.

## Rebuilding the catalog

```bash
python tools/build_catalog.py --manifest <image-manifest.json> \
  --feature-manifest <featured-manifest.json>
```

The image manifest maps `heroes/<slug>` and `skins/<id>` to sampled palettes;
the featured manifest adds `featured/<id>`. The bundled `data/catalog.json` is
already generated, so this is only needed after adding new packs or art.

## Credits

Hero names, skins and artwork belong to Moonton and the respective artists.
Fan-made project, not affiliated with Moonton.
