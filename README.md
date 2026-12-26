# JayScript — MLBB Skin Library

A fast, dependency-free homepage for browsing Mobile Legends: Bang Bang skins, with local artwork, per-image color theming, Safelinku-gated downloads, and a local-only skin manager.

**Live:** https://jayscript.vercel.app/

## What's inside

- **133 heroes / 1,096 skins** from the MLBB catalog, sorted newest first
- Local artwork in `assets/art/` — the public site does not connect to R2 or any cloud bucket
- Featured carousel, role and rarity filters, hero view, instant search, favorites, light/dark theme
- Every skin starts hidden/unavailable until it has **ZIP** and **3105** SafelinkU links
- Each published skin offers two buttons: **Download ZIP file** and **Download 3105 file**
- Optional **rewarded-ad unlock gate** (`assets/js/rewarded-ads.js`) — disabled by default; an opt-in modal that, once a rewarded-video network is connected, unlocks a skin's downloads for the tab session before opening the same SafelinkU gate
- Local **skin manager** (`admin.html`) with manual link editing and a **Cloud links** batch tool for SafelinkU
- Private Cloudflare Worker (`jayscript-downloads`) that streams the existing R2 packages after the SafelinkU gate, without changing the Jaycole injector Worker or its bucket

## Structure

```
index.html                     # Homepage
privacy.html                   # Public privacy policy (legal page)
terms.html                     # Public terms of use (legal page)
contact.html                   # Public contact page (legal page)
admin.html                     # Local-only skin manager (noindex; never deploy publicly)
data/catalog.json              # Generated catalog: heroes, skins, palettes, art paths
data/availability.json         # Publish overrides (catalog skins are hidden by default)
data/custom-skins.json         # Custom skins + public SafelinkU links for every skin
assets/art/                    # Local artwork: heroes/, skins/, featured/, custom/
assets/css/style.css           # Public design tokens + components
assets/css/admin.css           # Admin page layout
assets/js/theme-init.js        # Tiny pre-paint theme loader (keeps CSP script-src 'self')
assets/js/main.js              # Public rendering, filters, search, favorites, downloads
assets/js/rewarded-ads.js      # Optional rewarded-ad unlock gate (disabled by default)
assets/js/admin.js             # Admin publish toggles, link editor, Cloud links UI
cloudflare/jayscript-downloads/
  wrangler.toml                # Separate read-only download Worker config
  worker.js                    # Signed downloads: asset ZIPs + raw 3105 packages
  manifest.json                # Cloud package keys, sizes, CRC32, download filenames
tools/admin_launcher.pyw       # Local-only admin server + batch API + live deploy API
tools/mobile_preview.py        # Local public-only server for the phone-frame mobile preview
mobile-preview.html            # Local mobile preview UI (never deployed)
tools/batch_service.py         # Cloud-link batch runner + SafelinkU client
tools/cloud_downloads.py       # DPAPI signing key store + HMAC URL signer + checks
tools/build_cloud_manifest.py  # Builds cloudflare/jayscript-downloads/manifest.json
tools/build_cloud_zips.py      # Decrypts local packages into real asset ZIPs + uploads to R2
tools/site_deploy.py           # Public-only staging + Vercel deploy
tools/build_catalog.py         # Rebuild data/catalog.json from catalog + image manifest
vercel.json, 404.html          # Vercel security headers + custom 404
.vercelignore                  # Extra guard against uploading private files from repo root
robots.txt                     # Blocks admin paths from crawlers
```

All public artwork is bundled in `assets/art`: `heroes/<slug>.webp`, `skins/<skin-id>.webp`, `featured/<skin-id>.webp` (480×780 cards and 960×1560 carousel art).

## Opening the skin manager (local only)

The admin page refuses to run on a public hostname and refuses to run in an iframe. It also checks for a random per-launch token injected by the local launcher, so serving the repository with a plain static server is not enough for cloud-link batches.

Use the **JayScript Admin** desktop shortcut (or run the launcher):

```bash
python tools/admin_launcher.pyw
# or double-click the JayScript Admin shortcut on the Desktop
```

The launcher listens only on `127.0.0.1` (port `8765`, next free port if busy) and serves only `admin.html`, `assets/`, `data/`, and `index.html` (local preview). The **Open site** button and brand link open the live site at https://jayscript.vercel.app/ in a new tab. Launching it again reuses the running instance.

## Mobile preview

```bash
python tools/mobile_preview.py
# or double-click the JayScript Mobile Preview desktop shortcut
```

Opens `http://127.0.0.1:4173/` with the current homepage inside a phone frame. Use the **Android 360**, **iPhone 14 390** and **Large 430** buttons to check mobile layouts, **Reload** to refresh the preview, and **Open live site** for the deployed page. The preview server binds only to `127.0.0.1`, serves only public site files (admin files, `tools/`, and `.jayscript-local/` return 404), and launching it again reuses the running instance.

## Unlocking publishing

Publishing is gated by your own GitHub token, so nothing in the repo can publish by itself.

1. Open the admin page through the **JayScript Admin** shortcut.
2. Press **Unlock** and paste a fine-grained GitHub token for `Jaskls/skinvault` with **Contents: Read and write** ([create one](https://github.com/settings/personal-access-tokens/new)).
3. The token is checked against the GitHub API, kept in `sessionStorage` for this tab only, and cleared by **Lock** or closing the tab.

The token is sent only to `api.github.com`; it is never written into the project or local batch files. Without a token you can still edit with a connected folder (**Connect folder**, Chrome/Edge File System Access API) or download the JSON files.

## Cloud downloads (SafelinkU → private Worker → R2)

### How the download path works

1. The public site shows only **SafelinkU gate links** from `data/custom-skins.json` — never a direct package URL.
2. Clicking **Download ZIP file** or **Download 3105 file** opens the SafelinkU gate.
3. After the gate, SafelinkU redirects to a signed URL on the separate `jayscript-downloads` Worker:
   `https://jayscript-downloads.jaylou.workers.dev/f/<skin-id>/<signature>.<zip|3105>`
4. The Worker validates the HMAC-SHA256 signature and streams the download from private R2 storage:
   - `.3105` — the original package, sent directly (supports byte ranges).
   - `.zip` — a real asset ZIP with the package's files unpacked under `Art/`, `Audio/`, `UI/`, etc. (not a `.3105` wrapper), read from the separate private `jayscript-zips` bucket and supporting byte ranges.

### Security and isolation

- **Separate Worker:** `jayscript-downloads` is deployed from `cloudflare/jayscript-downloads/` and is not the Jaycole injector runtime (`jaycole-v2`). It has no D1 binding, no license routes, no custom routes, and no write operations. The existing `jaycole-v2` Worker, its D1 database, and existing objects in `jaycole-skins` are not modified.
- **Read-only storage access:** the Worker only calls R2 `head`/`get` on exact manifest keys, checking the existing `jaycole-skins` bucket first and then a separate small `jayscript-extra` bucket (used for packages not yet in the injector bucket, currently **Kimmy – Starbound Sentry**). Asset ZIPs are read from the isolated `jayscript-zips` bucket. Nothing writes to any of those buckets from the Worker.
- **Unguessable signed URLs:** every ZIP/3105 download requires `HMAC-SHA256(secret, "v1|<skin-id>|<kind>")`. The 32-byte secret exists only as the Worker secret `DOWNLOAD_SIGNING_KEY` and in the DPAPI-encrypted local file `.jayscript-local/cloud-downloads.bin`. Signed URLs are generated locally only when creating SafelinkU links and are never saved to git, `data/`, or the job result.
- **No catalogue or directory:** the Worker has no listing endpoint, no health endpoint, no CORS headers, no public R2 URL, and returns a plain **404** for invalid signatures, unknown skins, or missing paths. `Cache-Control: private, no-store`, `Content-Security-Policy: default-src 'none'; sandbox`, `X-Download-Options: noopen`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex`, `Referrer-Policy: no-referrer`, and cross-origin isolation headers are sent.
- **Download abuse guard:** the Worker uses a per-IP Cloudflare rate limit (`60` requests per minute) so a scraped or leaked signed URL cannot be hammered across the whole catalog. Legitimate downloads use 1–2 requests per file.
- **Private buckets verified:** `jaycole-skins`, `jayscript-extra`, and `jayscript-zips` have R2 public (`r2.dev`) access disabled and no public custom domains. The public site bundles only artwork and gate links; package and ZIP files are never staged or served publicly.
- **Hardened public site:** strict CSP without inline script execution (`theme-init.js` replaces the inline theme bootstrap), tightened `img-src` (no arbitrary HTTPS), HSTS, COOP/CORP, `X-Permitted-Cross-Domain-Policies: none`, and `assets/packs/` is no longer deployable. Internal catalog fields (`r2`, `size`, `version`, `publishedAt`) are stripped when staging `data/catalog.json`.
- **No bulk scrape from this layer:** an attacker cannot enumerate the manifest or generate a valid URL for another skin. Someone who completes a gate can still download (or re-share) that one file — that is inherent to a public download gate, so files cannot be made unshareable once downloaded; the goal is preventing gate bypass, direct R2 access, and catalog-wide scraping.
- **Injector untouched:** the existing Jaycole injector Worker remains exactly as it was because other apps rely on it; this repository does not link to it or publish its endpoints.

### Rebuilding the manifest / deploying the Worker

The manifest maps every published Jaycole package to its JayScript catalog id:

```bash
python tools/build_cloud_manifest.py
```

It reads `C:\Users\Jhaim\jaycole-data\jaycole.sqlite` and the local `.3105` packages, verifies size/SHA-256, computes CRC32, and writes `cloudflare/jayscript-downloads/manifest.json`. It never touches R2.

Build and upload the real asset ZIPs used by the `.zip` download links (reads the local packages, decrypts them, strips the `Documents/dragon2017/assets/` prefix, and uploads to the private `jayscript-zips` bucket under `v1/zip/<source-id>.zip`):

```bash
python tools/build_cloud_zips.py
# optional: --direct bypasses a slow local HTTP proxy for the R2 upload
```

The tool is resumable via `.jayscript-local/cloud-zips-state.json` (ignored by git). Run it again for any newly published package before sharing its ZIP gate. It never touches `jaycole-skins` or `jayscript-extra`.

One-time Worker setup (already done on this PC; the secret is not printed or committed):

```bash
python tools/cloud_downloads.py keygen
# Set the saved key as the Worker secret (read the value locally, never commit it):
python -c "import sys; sys.path.insert(0, 'tools'); import cloud_downloads; print(cloud_downloads.DEFAULT_KEYSTORE.load_text())" | wrangler secret put DOWNLOAD_SIGNING_KEY --config cloudflare/jayscript-downloads/wrangler.toml
wrangler deploy --config cloudflare/jayscript-downloads/wrangler.toml
```

Verify the Worker accepts signed URLs and rejects unsigned ones:

```bash
python tools/cloud_downloads.py check --skin-id source-aamon-1095
python tools/cloud_downloads.py check --skin-id source-kimmy-107110
```

To publish a package that is missing from `jaycole-skins`, upload it only to the separate `jayscript-extra` bucket under the same key pattern (`v2/skin/<source-id>.3105`) and keep it in `manifest.json`; `jaycole-skins` stays untouched.

## Rewarded-ad unlock gate (pre-launch scaffold)

`assets/js/rewarded-ads.js` is an opt-in rewarded-video gate that stays **disabled** (`CONFIG.enabled = false`) until an approved ad network is connected. While disabled, every download button opens its SafelinkU gate directly, exactly as before. The page never exposes Worker or signed URLs: the button's original `sfl.gl` link is still the final destination.

When enabled and a visitor clicks **Download ZIP file** or **Download 3105 file**, a dialog offers *Watch ad & unlock* or *Not now*. A completed ad unlocks both ZIP and 3105 for that skin in the tab (`sessionStorage`); a closed/declined ad keeps it locked. Unavailable/no-fill and provider errors unlock as a fallback so visitors are never stranded.

To connect a network later:

1. Implement the adapter in `assets/js/rewarded-ads.js` (replace `defaultProvider`, returning `{ status: 'completed' | 'closed' | 'unavailable' | 'error' }` from the network's completion callback).
2. Set `CONFIG.enabled = true` and add only that network's required origins to the `vercel.json` CSP (keep `script-src 'self'` and avoid `unsafe-inline` for scripts).
3. Load the network's script from `index.html` if required, then test locally on `127.0.0.1` using `window.JayScriptRewardedAdsTest` (localhost-only hook; not exposed on the live site) for completed, closed-early, no-fill, error, focus-trap and mobile flows.

## Cloud link batches (SafelinkU → admin)

The local launcher includes a **Cloud links** workflow. It reads a folder/batch manifest, matches catalog skins to packages already in the cloud library, creates two SafelinkU gates per skin (one for the signed ZIP URL, one for the signed 3105 URL), and queues the public gate links for one-click apply/publish in admin. No package is uploaded and no MediaFire account is needed.

### 1. One-time SafelinkU setup

Open **Cloud links** and expand **Edit credentials**:

- **SafelinkU API token** — in your SafelinkU account: **Tools → Developer API**
- The **cloud signing key** is stored automatically on this PC in `.jayscript-local/cloud-downloads.bin` (DPAPI-encrypted, tied to your Windows user). It is not shown in the admin UI.

Press **Save credentials**. The SafelinkU token is encrypted with Windows DPAPI in `.jayscript-local/credentials.bin`. `.jayscript-local/` is ignored by git and is never deployed. Credentials are never returned to the page after saving; use **Forget saved token** to remove the SafelinkU token.

### 2. Batch folder formats

**`batch.json` manifest** — used by the staged Jaycole folder (`D:\jaycole-import-batch\batch.json` on the USB drive):

```json
{
  "skins": [
    {
      "id": "source-aldous-649",
      "slug": "aldous-mistbender-aldous",
      "autoZip": true,
      "3105": "files/source-aldous-649.3105"
    }
  ]
}
```

- `id` must be a catalog skin that exists in `cloudflare/jayscript-downloads/manifest.json`.
- `3105` is required by the scanner so the folder can be matched, but cloud link creation does not upload it.
- `tools/prepare_jaycole_batch.py` builds this folder from the Jaycole SQLite catalog and packages (default skips the two already-linked skins and Jaycole-unpublished rows; `--include-linked` / `--include-unpublished` change that).
- Flat folders / folder-per-skin layouts are still scanned the same way (`<hero>-<skin-name>.3105` + optional `.zip` / cover), but cloud links are only created for catalog skins already in the manifest.

### 3. Scan, create links, apply

1. Click **Cloud links** → **Browse...** (or type the folder path) → **Scan folder**.
2. Review the detected skins. All rows should show **Catalog skin**.
3. Click **Create cloud links**. The launcher signs the private ZIP/3105 URLs locally, creates two SafelinkU links per skin (aliases like `js-<slug>-zip` / `js-<slug>-3105`), and keeps only the gate URLs in the job. Progress is shown per skin; **Retry failed** resumes and skips gates already created.
4. When finished, click **Apply results**. Only the SafelinkU gate URLs are added to `data/custom-skins.json`; existing catalog skins are published via `data/availability.json`.
5. With **Publish after applying** checked, results are committed immediately via your unlocked admin token (or written to the connected folder). When admin is open from the JayScript Admin shortcut, the launcher then deploys the public site to Vercel automatically. You can also untick it and press **Save** later.

Notes:

- SafelinkU requests are throttled to 1.15 seconds to stay under its API rate limit. Temporary rate-limit and 5xx errors retry automatically.
- Jobs and logs live in `.jayscript-local/jobs/` and `.jayscript-local/batch.log` (ignored by git). A job interrupted by closing the launcher can be resumed with **Retry failed**.
- Only the official SafelinkU API is used for link creation; direct download URLs are signed locally and sent only as the SafelinkU destination.
- For newly added cloud packages, run `python tools/build_cloud_zips.py` after updating `manifest.json` so the `.zip` gate serves the real asset ZIP; the `.3105` gate reads the package bucket directly.

## Adding or editing a skin manually

1. Open the admin page and unlock (or connect the project folder).
2. Press **Add skin**, pick the hero, name, rarity and release, and upload a cover.
3. Paste your **ZIP Safelinku link** and **3105 Safelinku link** (from https://safelinku.com/member/links/new). Visitors see both download options; each opens its Safelinku gate.
4. **Never paste a signed cloud download URL into public data or the direct-link fields** — use SafelinkU gates for cloud-hosted skins. The direct-link options under **More options** are only for local asset packs or legacy links.
5. Press **Add skin** to publish (GitHub commit or folder write).

To change links on an existing skin, press **Edit links / Attach links** on its row. Every skin stays hidden/unavailable until it is published and has at least one valid link.

## Publishing and availability

- Toggling a skin's switch changes `data/availability.json` (catalog skins start with `pub: false`; overrides set them live/hidden). **Unsaved** only counts changes that differ from what you last saved.
- **Publish linked** publishes every skin that has a ZIP or 3105 link attached.
- When unlocked with GitHub, only changed JSON files are committed; new covers are committed before the JSON. With a connected folder, files are written directly into the project.
- When admin is opened from the **JayScript Admin** desktop shortcut (or `tools/admin_launcher.pyw`), saving also runs the local deploy API: it fast-forwards local `main` from GitHub, stages only public files, and deploys Vercel project `jayscript`. If the local deploy fails, admin warns you and the next **Save library** retries it.
- The public site reads links from `data/custom-skins.json` (works for both catalog and custom skin ids) and availability overrides from `data/availability.json`. `downloadsEnabled` stays `false`. Published skins with download links are sorted first in the skin list and featured first in the homepage carousel.

## Run locally

```bash
python -m http.server 4173
```

Open `http://127.0.0.1:4173/` for the public homepage. For the manager and cloud links batch, always use `python tools/admin_launcher.pyw` (or the desktop shortcut) instead.

## Deploying the public site (Vercel)

The public site is hosted on Vercel project `jayscript` at https://jayscript.vercel.app/. Publishing from admin normally deploys it automatically through the local launcher. You can also run the public-only deploy manually:

```bash
python tools/site_deploy.py
```

`site_deploy.py` stages only the public files (`index.html`, `privacy.html`, `terms.html`, `contact.html`, `404.html`, `robots.txt`, `vercel.json`, `data/*.json`, `assets/css/style.css`, `assets/js/main.js`, `assets/js/theme-init.js`, `assets/js/rewarded-ads.js`, and `assets/art/`). **Admin files are never staged** (`admin.html`, `assets/js/admin.js`, `assets/css/admin.css`, `tools/`, `cloudflare/`, `.jayscript-local/`, `.wrangler/`); `assets/packs/` and package files are excluded too, and internal R2 metadata is stripped from the staged `data/catalog.json`. It deploys with the Vercel CLI (`npx vercel@69.10.0 deploy <staged> --prod --project jayscript --create-if-missing --yes --json`).

One-time setup on this PC: run `npx vercel@69.10.0 login` (or set `VERCEL_TOKEN` in the environment) so `site_deploy.py` and the local admin launcher can deploy non-interactively. The security headers live in `vercel.json`; `.vercelignore` is a second guard in case the repo root is ever deployed directly, though normal deploys only upload the staged folder. Vercel's free Hobby plan is for personal, non-commercial use; an ad-supported site may require Vercel Pro.

The legal pages must use a real public contact email. `site_deploy.py` refuses to stage the site while the placeholder `YOUR_EMAIL@example.com` remains in `privacy.html`, `terms.html`, or `contact.html`. Replace it in all three files (and update the `TODO(contact-email)` comments) before deploying; once an ad network is approved, add its `ads.txt` entry when required. The legal pages are linked from the footer on every public page.

After deploying, verify `/admin.html` and `/assets/js/admin.js` return 404 on the live site.

## Rebuilding the catalog

```bash
python tools/build_catalog.py --manifest <image-manifest.json> \
  --feature-manifest <featured-manifest.json>
```

The image manifest maps `heroes/<slug>` and `skins/<id>` to sampled palettes; the featured manifest adds `featured/<id>`. The bundled `data/catalog.json` is already generated, so this is only needed after adding new packs or art.

## Credits

Hero names, skins and artwork belong to Moonton and the respective artists. Fan-made project, not affiliated with Moonton.
