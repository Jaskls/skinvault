# JayScript — MLBB Skin Library

A fast, dependency-free homepage for browsing Mobile Legends: Bang Bang skins, with local artwork, per-image color theming, Safelinku-gated downloads, and a local-only skin manager.

**Live:** https://jayscript.pages.dev/

## What's inside

- **133 heroes / 1,096 skins** from the MLBB catalog, sorted newest first
- Local artwork in `assets/art/` — no cloud bucket or Cloudflare/R2 connection at runtime
- Featured carousel, role and rarity filters, hero view, instant search, favorites, light/dark theme
- Every skin starts hidden/unavailable until you attach **ZIP** and **3105** download links
- Each published skin offers two buttons: **Download ZIP file** and **Download 3105 file**
- Local **skin manager** (`admin.html`) with manual link editing and a **Batch upload** tool for MediaFire + SafelinkU

## Structure

```
index.html                     # Homepage
admin.html                     # Local-only skin manager (noindex; never deploy publicly)
data/catalog.json              # Generated catalog: heroes, skins, palettes, art paths
data/availability.json         # Publish overrides (catalog skins are hidden by default)
data/custom-skins.json         # Custom skins + links for every skin
assets/art/                    # Local artwork: heroes/, skins/, featured/, custom/
assets/css/style.css           # Public design tokens + components
assets/css/admin.css           # Admin page layout
assets/js/main.js              # Public rendering, filters, search, favorites, downloads
assets/js/admin.js             # Admin publish toggles, link editor, batch upload UI
tools/admin_launcher.pyw       # Local-only admin server + batch API + live deploy API
tools/batch_service.py         # MediaFire / SafelinkU clients, folder scan, job runner
tools/site_deploy.py           # Public-only staging + Cloudflare Pages deploy
tools/build_catalog.py         # Rebuild data/catalog.json from catalog + image manifest
_headers, _redirects, 404.html # Cloudflare Pages security/404 config
robots.txt                     # Blocks admin paths from crawlers
```

All public artwork is bundled in `assets/art`: `heroes/<slug>.webp`, `skins/<skin-id>.webp`, `featured/<skin-id>.webp` (480×780 cards and 960×1560 carousel art).

## Opening the skin manager (local only)

The admin page refuses to run on a public hostname and refuses to run in an iframe. It also checks for a random per-launch token injected by the local launcher, so serving the repository with a plain static server is not enough for batch uploads.

Use the **JayScript Admin** desktop shortcut (or run the launcher):

```bash
python tools/admin_launcher.pyw
# or double-click the JayScript Admin shortcut on the Desktop
```

The launcher listens only on `127.0.0.1` (port `8765`, next free port if busy) and serves only `admin.html`, `assets/`, `data/`, and `index.html` (local preview). The **Open site** button and brand link open the live site at https://jayscript.pages.dev/ in a new tab. The launcher opens `http://127.0.0.1:8765/admin.html` in your browser. Launching it again reuses the running instance.

## Unlocking publishing

Publishing is gated by your own GitHub token, so nothing in the repo can publish by itself.

1. Open the admin page through the **JayScript Admin** shortcut.
2. Press **Unlock** and paste a fine-grained GitHub token for `Jaskls/skinvault` with **Contents: Read and write** ([create one](https://github.com/settings/personal-access-tokens/new)).
3. The token is checked against the GitHub API, kept in `sessionStorage` for this tab only, and cleared by **Lock** or closing the tab.

The token is sent only to `api.github.com`; it is never written into the project or local batch files. Without a token you can still edit with a connected folder (**Connect folder**, Chrome/Edge File System Access API) or download the JSON files.

## Batch upload (MediaFire → SafelinkU → admin)

The local launcher includes a **Batch upload** workflow. It uploads files from a folder on your PC to MediaFire using the official MediaFire API, creates a SafelinkU gate link for each file using the SafelinkU API, and queues the results for one-click apply/publish in the admin page.

### 1. One-time API setup

Open **Batch upload** and expand **Edit credentials**:

- **SafelinkU API token** — in your SafelinkU account: **Tools → Developer API**
- **MediaFire email + password** — your MediaFire account
- **MediaFire app ID + API key** — create an app at MediaFire → Developers

Press **Save credentials**. They are encrypted with Windows DPAPI and stored in `.jayscript-local/credentials.bin`, tied to your Windows user account. `.jayscript-local/` is ignored by git and is never deployed. Credentials are never returned to the page after saving; use **Forget saved credentials** to remove them.

### 2. Put your files in a folder

Use any one of these layouts (the scan auto-detects them):

**Flat folder** — the simplest:

```
batch-upload/
  bruno-the-purifier.zip
  bruno-the-purifier.3105
  bruno-the-purifier.webp        # optional cover for a new custom skin
  granger-harbinger-of-chaos.zip
  granger-harbinger-of-chaos.3105
  granger-harbinger-of-chaos.webp
```

Filenames should be `<hero>-<skin-name>`. If the name matches an existing catalog skin (for example `bruno-the-purifier`), the uploaded links are attached to that catalog skin. If the hero is recognized but the skin name is new, it becomes a new custom skin.

**Folder per skin** — one subfolder per skin with one `.zip`, one `.3105`, and optionally one cover image:

```
batch-upload/
  granger-harbinger-of-chaos/
    pack.zip
    mod.3105
    cover.webp
```

Or name the folder with just the hero and the files with the skin name:

```
batch-upload/
  granger/
    harbinger-of-chaos.zip
    harbinger-of-chaos.3105
```

**`batch.json` manifest** — put this at the folder root when you want explicit control:

```json
{
  "skins": [
    {
      "hero": "granger",
      "name": "Harbinger of Chaos",
      "rarity": "Epic",
      "release": "2026-11",
      "zip": "files/granger-harbinger-of-chaos.zip",
      "3105": "files/granger-harbinger-of-chaos.3105",
      "cover": "files/granger-harbinger-of-chaos.webp"
    }
  ]
}
```

- Paths are relative to the selected folder (`..` is rejected).
- Use `"id": "source-bruno-101210"` to attach links to a specific catalog skin by id.
- `release` is `YYYY-MM` or `YYYY-MM-DD`; `rarity` is optional (defaults to `Skin`).
- If `hero` is missing or not recognized, the scan still lists the entry with **Choose hero...** so you can fix it in the admin UI before uploading.
- Set `"autoZip": true` and omit `"zip"` to build each stored ZIP from its `.3105` on the fly while uploading (no extra 10 GB of ZIP files on disk). `tools/prepare_jaycole_batch.py` uses this to stage the existing Jaycole site packages as zero-copy hard links in `C:\Users\Jhaim\jaycole-import-batch`.

### 3. Scan, upload, apply

1. Click **Batch upload** → **Browse...** (or type the folder path) → **Scan folder**.
2. Review the detected skins. Existing catalog matches are shown as **Catalog skin**; new skins let you edit **Hero**, **Skin name**, **Rarity**, and **Release** inline. Fix any row showing **Choose hero...**.
3. Click **Upload & create links**. The launcher uploads both files per skin to MediaFire, gets the direct download links, and creates two SafelinkU links (one for ZIP, one for 3105). Progress is shown per skin; if something fails, **Retry failed** resumes and skips files that already uploaded.
4. When finished, click **Apply results**. Links are added to the library; existing catalog skins are published via `data/availability.json`, and new custom skins are added to `data/custom-skins.json` (covers uploaded to `assets/art/custom/<id>.webp`).
5. With **Publish after applying** checked, results are committed immediately via your unlocked admin token (or written to the connected folder). When admin is open from the JayScript Admin shortcut, the launcher then deploys the public site to Cloudflare Pages automatically. You can also untick it and press **Save** later.

Notes:

- Covers for existing catalog skins are not replaced — catalog art stays as-is. Covers for new custom skins are converted to 3:4 WebP and saved as `assets/art/custom/<id>.webp`.
- SafelinkU requests are throttled to stay under its API rate limit. Temporary rate-limit and 5xx errors retry automatically.
- Upload jobs and logs live in `.jayscript-local/jobs/` and `.jayscript-local/batch.log` (ignored by git). A job that was interrupted by closing the launcher can be resumed with **Retry failed**.
- Only official MediaFire and SafelinkU APIs are used. No bypass/downloader tools are involved.

## Adding or editing a skin manually

1. Open the admin page and unlock (or connect the project folder).
2. Press **Add skin**, pick the hero, name, rarity and release, and upload a cover.
3. Paste your **ZIP Safelinku link** and **3105 Safelinku link** (from https://safelinku.com/member/links/new). Visitors see both download options; each opens its Safelinku gate.
4. Optional direct file links or a small pack upload are under **More options (direct link / upload)**.
5. Press **Add skin** to publish (GitHub commit or folder write).

To change links on an existing skin, press **Edit links / Attach links** on its row. Every skin stays hidden/unavailable until it is published and has at least one valid link.

## Publishing and availability

- Toggling a skin's switch changes `data/availability.json` (catalog skins start with `pub: false`; overrides set them live/hidden). **Unsaved** only counts changes that differ from what you last saved.
- **Publish linked** publishes every skin that has a ZIP or 3105 link attached.
- When unlocked with GitHub, only changed JSON files are committed; new covers are committed before the JSON. With a connected folder, files are written directly into the project.
- When admin is opened from the **JayScript Admin** desktop shortcut (or `tools/admin_launcher.pyw`), saving also runs the local deploy API: it fast-forwards local `main` from GitHub, stages only public files, and deploys Cloudflare Pages project `jayscript`. If the local deploy fails, admin warns you and the next **Save library** retries it.
- The public site reads links from `data/custom-skins.json` (works for both catalog and custom skin ids) and availability overrides from `data/availability.json`. `downloadsEnabled` stays `false`. Published skins with download links are sorted first in the skin list and featured first in the homepage carousel.

## Run locally

```bash
python -m http.server 4173
```

Open `http://127.0.0.1:4173/` for the public homepage. For the manager and batch upload, always use `python tools/admin_launcher.pyw` (or the desktop shortcut) instead.

## Deploying the public site (Cloudflare Pages)

The public site is hosted on Cloudflare Pages project `jayscript` at https://jayscript.pages.dev/. Publishing from admin normally deploys it automatically through the local launcher. You can also run the public-only deploy manually:

```bash
python tools/site_deploy.py
```

`site_deploy.py` stages only the public files (`index.html`, `_headers`, `_redirects`, `404.html`, `robots.txt`, `data/*.json`, `assets/css/style.css`, `assets/js/main.js`, `assets/art/`, and `assets/packs/`). **Admin files are never staged** (`admin.html`, `assets/js/admin.js`, `assets/css/admin.css`, `tools/`, `.jayscript-local/`). It deploys with Wrangler (`pages deploy ... --project-name jayscript --branch main --commit-dirty=true`) using the Wrangler login already on this PC.

After deploying, verify `/admin.html` and `/assets/js/admin.js` return 404 on the live site.

## Rebuilding the catalog

```bash
python tools/build_catalog.py --manifest <image-manifest.json> \
  --feature-manifest <featured-manifest.json>
```

The image manifest maps `heroes/<slug>` and `skins/<id>` to sampled palettes; the featured manifest adds `featured/<id>`. The bundled `data/catalog.json` is already generated, so this is only needed after adding new packs or art.

## Credits

Hero names, skins and artwork belong to Moonton and the respective artists. Fan-made project, not affiliated with Moonton.
