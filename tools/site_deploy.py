"""Stage and deploy the public JayScript site to Cloudflare Pages.

Only public files are copied into the staging folder:
index.html, 404.html, robots.txt, _headers, _redirects, data/*.json,
assets/css/style.css, assets/js/main.js, assets/js/theme-init.js,
assets/art/**. Internal R2 fields are stripped from the public catalog.
Admin files, tools, local state, docs, and package/pack files are never staged.

The local admin launcher calls ``deploy_public_site`` after publishing to
GitHub. It can also be run directly:

    python tools/site_deploy.py
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import batch_service  # noqa: E402

ROOT = batch_service.ROOT
LOCAL_DIR = batch_service.LOCAL_DIR
DEPLOY_LOG = LOCAL_DIR / "deploy.log"

PROJECT = "jayscript"
PROD_URL = "https://jayscript.pages.dev/"
RAW_BASE = "https://raw.githubusercontent.com/Jaskls/skinvault/main/"

PUBLIC_ROOT_FILES = ("index.html", "privacy.html", "terms.html", "contact.html", "404.html", "robots.txt", "_headers", "_redirects")
PUBLIC_LEGAL_FILES = ("privacy.html", "terms.html", "contact.html")
CONTACT_PLACEHOLDER = "YOUR_EMAIL@example.com"
PUBLIC_DATA_FILES = ("catalog.json", "custom-skins.json", "availability.json")
PUBLIC_SINGLE_ASSETS = ("css/style.css", "js/main.js", "js/theme-init.js", "js/rewarded-ads.js")
PUBLIC_ASSET_DIRS = ("art",)
PRIVATE_SKIN_FIELDS = ("r2", "size", "version", "publishedAt")
SAFE_ASSET = re.compile(r"^assets/art/[a-z0-9][a-z0-9/_.-]*$")
DEPLOY_TIMEOUT = 240


ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")


def _clean_output(text: str) -> str:
    return ANSI_RE.sub("", str(text or ""))


def _tail(text: str, limit: int = 700) -> str:
    lines = [line.strip() for line in _clean_output(text).splitlines() if line.strip()]
    joined = "\n".join(lines)
    return joined[-limit:]


def _sync_wrangler_auth() -> None:
    """Mirror the Wrangler login into the legacy config path when needed.

    Wrangler switches to ``~/.wrangler/config/default.toml`` as soon as the
    ``~/.wrangler`` directory exists (for logs/tmp), even if the OAuth config
    was saved under ``%APPDATA%/xdg.config/.wrangler``. Keeping the newest
    login in both places makes non-interactive deploys from the launcher work.
    """
    legacy = Path.home() / ".wrangler" / "config" / "default.toml"
    candidates = [legacy]
    appdata = os.environ.get("APPDATA", "")
    if appdata:
        candidates.append(
            Path(appdata) / "xdg.config" / ".wrangler" / "config" / "default.toml"
        )
    existing = [path for path in candidates if path.is_file()]
    if not existing:
        return
    newest = max(existing, key=lambda path: path.stat().st_mtime)
    if newest == legacy:
        return
    try:
        legacy.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(newest, legacy)
    except OSError:
        pass


def _run(cmd, timeout, env=None):
    merged = os.environ.copy()
    if env:
        merged.update(env)
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.run(
        cmd,
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=merged,
        creationflags=flags,
    )


def _log(text: str) -> None:
    try:
        LOCAL_DIR.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        with open(DEPLOY_LOG, "a", encoding="utf-8") as fh:
            fh.write(f"\n--- {stamp} ---\n{text}\n")
    except OSError:
        pass


def _write_text(path: Path, text: str) -> None:
    clean = str(text).replace("\r\n", "\n").replace("\r", "\n")
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(clean)


def _validate_json_object(text: str, label: str) -> None:
    try:
        value = json.loads(text)
    except Exception as exc:
        raise batch_service.ServiceError(f"{label} is not valid JSON: {exc}") from None
    if not isinstance(value, dict):
        raise batch_service.ServiceError(f"{label} must be a JSON object")


def _stage_catalog(src: Path, dst: Path) -> None:
    """Copy the catalog without internal cloud/R2 metadata for the public site."""
    try:
        catalog = json.loads(src.read_text(encoding="utf-8"))
    except Exception as exc:
        raise batch_service.ServiceError(f"Invalid data/catalog.json: {exc}") from None
    if not isinstance(catalog, dict):
        raise batch_service.ServiceError("data/catalog.json must be a JSON object")
    skins = catalog.get("skins")
    if isinstance(skins, list):
        for skin in skins:
            if isinstance(skin, dict):
                for field in PRIVATE_SKIN_FIELDS:
                    skin.pop(field, None)
    dst.write_text(
        json.dumps(catalog, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )


def _stage_public(stage: Path) -> None:
    for name in PUBLIC_ROOT_FILES:
        src = ROOT / name
        if not src.is_file():
            raise batch_service.ServiceError(f"Missing public file: {name}")
        shutil.copy2(src, stage / name)

    for name in PUBLIC_LEGAL_FILES:
        text = (stage / name).read_text(encoding="utf-8")
        if CONTACT_PLACEHOLDER in text:
            raise batch_service.ServiceError(
                f"{name} still contains the placeholder contact email; replace "
                f"{CONTACT_PLACEHOLDER} in privacy.html, terms.html and contact.html "
                "with a real public contact email before deploying."
            )

    data_dir = stage / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    for name in PUBLIC_DATA_FILES:
        src = ROOT / "data" / name
        if not src.is_file():
            raise batch_service.ServiceError(f"Missing public data file: data/{name}")
        if name == "catalog.json":
            _stage_catalog(src, data_dir / name)
        else:
            shutil.copy2(src, data_dir / name)

    for rel in PUBLIC_SINGLE_ASSETS:
        src = ROOT / "assets" / rel
        if not src.is_file():
            raise batch_service.ServiceError(f"Missing public asset: assets/{rel}")
        dst = stage / "assets" / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)

    for name in PUBLIC_ASSET_DIRS:
        src = ROOT / "assets" / name
        if src.is_dir():
            shutil.copytree(src, stage / "assets" / name, dirs_exist_ok=True)


def _git_sync() -> tuple[bool, str]:
    env = {"GIT_TERMINAL_PROMPT": "0"}
    try:
        fetch = _run(["git", "fetch", "origin", "main"], timeout=45, env=env)
        if fetch.returncode != 0:
            return False, _tail(fetch.stderr or fetch.stdout)
        merge = _run(["git", "merge", "--ff-only", "FETCH_HEAD"], timeout=30, env=env)
        if merge.returncode != 0:
            return False, _tail(merge.stderr or merge.stdout)
        return True, ""
    except Exception as exc:  # noqa: BLE001
        return False, str(exc)


def _walk_asset_refs(value):
    if isinstance(value, str):
        if SAFE_ASSET.fullmatch(value):
            yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _walk_asset_refs(item)
    elif isinstance(value, list):
        for item in value:
            yield from _walk_asset_refs(item)


def _clean_assets(values) -> list[str]:
    out: list[str] = []
    if not isinstance(values, list):
        return out
    for item in values:
        rel = str(item or "").strip()
        if not rel:
            continue
        if not SAFE_ASSET.fullmatch(rel) or ".." in rel.split("/"):
            raise batch_service.ServiceError(f"Invalid asset path: {rel[:80]}")
        if rel not in out:
            out.append(rel)
    return out


def _fetch_asset(rel: str, destinations: list[Path]) -> int:
    url = RAW_BASE + urllib.parse.quote(rel) + f"?t={int(time.time())}"
    last_error = None
    for attempt in range(4):
        try:
            req = urllib.request.Request(
                url,
                headers={"User-Agent": "JayScript-deploy", "Cache-Control": "no-cache"},
            )
            with urllib.request.urlopen(req, timeout=30) as res:
                data = res.read()
            if not data:
                raise batch_service.ServiceError(f"Empty file from GitHub: {rel}")
            for dest in destinations:
                dest.parent.mkdir(parents=True, exist_ok=True)
                tmp = dest.with_name(dest.name + ".tmp")
                tmp.write_bytes(data)
                os.replace(tmp, dest)
            return len(data)
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            if attempt < 3:
                time.sleep(0.8 + attempt * 0.7)
    raise batch_service.ServiceError(f"Could not fetch {rel} from GitHub: {last_error}")


def _wrangler_usable(js: Path) -> bool:
    try:
        package = js.parent.parent
    except Exception:  # noqa: BLE001
        return False
    roots = [package, package.parent, package / "node_modules"]
    for root in roots:
        if (root / "@cloudflare" / "workerd-windows-64").is_dir():
            return True
        if (root / "workerd" / "bin" / "workerd.exe").is_file():
            return True
    return False


def _wrangler_command() -> list[str]:
    override = os.environ.get("JAYSCRIPT_WRANGLER", "").strip()
    if override:
        if Path(override).suffix.lower() == ".js":
            node = shutil.which("node") or shutil.which("node.exe") or "node"
            return [node, override]
        return [override]

    node = shutil.which("node") or shutil.which("node.exe")
    if not node:
        raise batch_service.ServiceError(
            "Node.js is required to deploy the live site. Install Node.js or set JAYSCRIPT_WRANGLER."
        )

    candidates: list[Path] = []
    appdata = os.environ.get("APPDATA", "")
    localappdata = os.environ.get("LOCALAPPDATA", "")

    if appdata:
        global_js = Path(appdata) / "npm" / "node_modules" / "wrangler" / "bin" / "wrangler.js"
        if global_js.is_file() and _wrangler_usable(global_js):
            candidates.append(global_js)

    npx_root = Path(localappdata) / "npm-cache" / "_npx" if localappdata else None
    if npx_root and npx_root.is_dir():
        children = sorted(
            npx_root.iterdir(),
            key=lambda item: item.stat().st_mtime if item.exists() else 0,
            reverse=True,
        )
        for child in children:
            js = child / "node_modules" / "wrangler" / "bin" / "wrangler.js"
            if js.is_file() and _wrangler_usable(js):
                candidates.append(js)

    if candidates:
        return [node, str(candidates[0])]

    npx = shutil.which("npx.cmd") or shutil.which("npx")
    if not npx:
        raise batch_service.ServiceError(
            "Wrangler is not installed. Run npx wrangler login once, then try Save again."
        )
    comspec = os.environ.get("ComSpec") or "cmd.exe"
    return [comspec, "/c", npx, "--yes", "wrangler@3.114.17"]


def deploy_public_site(payload=None, *, sync_git: bool = True) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    LOCAL_DIR.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix="deploy-", dir=str(LOCAL_DIR)))
    started = time.time()
    output = ""
    try:
        synced, sync_note = _git_sync() if sync_git else (False, "skipped")

        _stage_public(stage)

        for key, name in (("availability", "availability.json"), ("custom", "custom-skins.json")):
            raw = payload.get(key)
            if raw is None:
                continue
            if not isinstance(raw, str):
                raise batch_service.ServiceError(f"data/{name} payload must be text")
            _validate_json_object(raw, f"data/{name}")
            _write_text(stage / "data" / name, raw)
            if not synced:
                _write_text(ROOT / "data" / name, raw)

        explicit = _clean_assets(payload.get("assets"))
        explicit_set = set(explicit)
        refs = set(explicit)
        for name in ("catalog.json", "custom-skins.json"):
            staged = stage / "data" / name
            try:
                obj = json.loads(staged.read_text(encoding="utf-8"))
            except Exception as exc:
                raise batch_service.ServiceError(f"Invalid data/{name}: {exc}") from None
            refs.update(_walk_asset_refs(obj))

        fetched = 0
        for rel in sorted(refs):
            stage_file = stage / rel
            local_file = ROOT / rel
            if rel in explicit_set and synced and local_file.is_file():
                continue
            if rel not in explicit_set and stage_file.is_file():
                continue
            if rel in explicit_set:
                _fetch_asset(rel, [stage_file, local_file])
                fetched += 1
            elif local_file.is_file():
                stage_file.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(local_file, stage_file)
            else:
                _fetch_asset(rel, [stage_file, local_file])
                fetched += 1

        _sync_wrangler_auth()
        cmd = _wrangler_command() + [
            "pages", "deploy", str(stage),
            "--project-name", PROJECT,
            "--branch", "main",
            "--commit-dirty=true",
        ]
        try:
            proc = _run(
                cmd,
                timeout=DEPLOY_TIMEOUT,
                env={
                    "WRANGLER_SEND_METRICS": "false",
                    "WRANGLER_HIDE_BANNER": "true",
                    "NO_COLOR": "1",
                },
            )
        except subprocess.TimeoutExpired:
            output = "wrangler timed out"
            raise batch_service.ServiceError(
                "Cloudflare deploy timed out. Check your connection and click Save to retry."
            ) from None

        output = _clean_output(((proc.stdout or "") + "\n" + (proc.stderr or "")).strip())
        if proc.returncode != 0:
            tail = _tail(output)
            raise batch_service.ServiceError(
                f"Cloudflare deploy failed: {tail or 'wrangler exited with an error'}"
            )

        match = re.search(r"https://([a-z0-9-]+)\.jayscript\.pages\.dev", output)
        deployment_url = match.group(0) if match else ""
        result = {
            "url": PROD_URL,
            "deploymentUrl": deployment_url,
            "synced": synced,
            "fetched": fetched,
            "seconds": round(time.time() - started, 1),
        }
        _log(
            f"ok synced={synced} fetched={fetched} seconds={result['seconds']}\n"
            f"deployment={deployment_url or 'unknown'}\n{sync_note}\n{_tail(output, 2000)}"
        )
        return result
    except batch_service.ServiceError as exc:
        if not output:
            output = str(exc)
        _log(f"failed: {exc}\nsynced={locals().get('synced')}\n{_tail(output, 3000)}")
        raise
    finally:
        shutil.rmtree(stage, ignore_errors=True)


if __name__ == "__main__":
    try:
        info = deploy_public_site()
        print(json.dumps({"ok": True, **info}, indent=2))
    except batch_service.ServiceError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2), file=sys.stderr)
        raise SystemExit(1)
