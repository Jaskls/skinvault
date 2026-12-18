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

## Unlocking the skin manager

Publishing is gated by your own GitHub credentials, so the public admin page
cannot be used to change anything.

1. Open `admin.html`.
2. Press **Unlock** and paste a fine-grained GitHub token for
   `Jaskls/skinvault` with **Contents: Read and write**
   ([create one](https://github.com/settings/personal-access-tokens/new)).
3. The token is checked against the GitHub API, kept in `sessionStorage` for
   this tab only, and cleared by **Lock** or closing the tab.

There is no password or shared secret in the site files, so visitors have
nothing to steal or bypass. Only a token that can already push to the
repository can publish; everything else is read-only.

## Adding a skin

1. Unlock the manager (see above), then press **Add skin**.
2. Pick the hero, name, rarity and release.
3. Upload a cover image (or paste an image URL).
4. Paste the **real file link** (MediaFire / direct / or upload a pack).
5. Paste your **Safelinku link** (from https://safelinku.com/member/links/new) —
   this is the link the Download/Get button opens first so you earn, then Safelinku
   forwards the user to the real file. (You can leave it blank for a direct link.)
6. Press **Add skin** — the cover, pack, and `data/custom-skins.json` are
   committed to GitHub in one go. GitHub Pages refreshes in about a minute.

**Connect folder** still works for local editing: it writes
`assets/art/custom/*`, `assets/packs/*`, and the JSON files straight into the
project folder using the File System Access API (Chrome/Edge), and you commit
with git as usual.

## Publishing a skin

1. Unlock the manager.
2. Flip a skin's switch on or off — the change commits `data/availability.json`
   automatically.
3. Only the file that actually changed is committed, so switches don't create
   noisy two-file commits.

A published skin with a file link gets a real **Get / Download** link. A
published skin without a file shows a button that explains no file is linked
yet. `downloadsEnabled` stays `false` in the manifest; download behavior is
driven per-skin by the links in `data/custom-skins.json`.

The admin page is intentionally unlinked and marked `noindex`, and it refuses
to run inside an iframe so it cannot be clickjacked.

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
