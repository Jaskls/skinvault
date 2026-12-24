"""Local-only mobile preview for the JayScript public site.

Serves the current public homepage inside a phone-sized frame on 127.0.0.1.
Only public files are reachable (index.html, public data, css/js/art,
and ``mobile-preview.html``); admin files, tools, packs, and local state
are never served. Nothing here is deployed to Cloudflare Pages.

Usage:
    python tools/mobile_preview.py
    python tools/mobile_preview.py --no-browser --port 4173
"""

from __future__ import annotations

import argparse
import atexit
import http.server
import json
import os
import posixpath
import re
import socketserver
import threading
import urllib.request
import webbrowser
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent
LOCAL_DIR = ROOT / ".jayscript-local"
RUNTIME_FILE = LOCAL_DIR / "mobile-preview.json"
HOST = "127.0.0.1"
DEFAULT_PORT = 4173
PREVIEW_MARKER = "mobile"

PUBLIC_ROOT_FILES = {
    "index.html",
    "privacy.html",
    "terms.html",
    "contact.html",
    "404.html",
    "robots.txt",
}
PUBLIC_DATA_FILES = {
    "data/catalog.json",
    "data/custom-skins.json",
    "data/availability.json",
}
PUBLIC_SINGLE_ASSETS = {
    "assets/css/style.css",
    "assets/js/main.js",
    "assets/js/theme-init.js",
    "assets/js/rewarded-ads.js",
}
SAFE_ASSET = re.compile(r"^assets/art/[a-z0-9][a-z0-9/_.-]*$")
PREVIEW_PAGE = "mobile-preview.html"


def _safe_rel_path(url_path: str) -> str | None:
    raw = unquote(url_path or "/")
    if "\x00" in raw or "\\" in raw or ":" in raw:
        return None
    path = posixpath.normpath(raw)
    if path in ("/", ".", ""):
        return PREVIEW_PAGE
    if path.startswith("/"):
        path = path[1:]
    if path in ("..",) or path.startswith("../") or "/../" in path:
        return None
    if path == PREVIEW_PAGE:
        return path
    if path in PUBLIC_ROOT_FILES or path in PUBLIC_DATA_FILES or path in PUBLIC_SINGLE_ASSETS:
        return path
    if SAFE_ASSET.fullmatch(path):
        return path
    return None


class PreviewHandler(http.server.SimpleHTTPRequestHandler):
    server_version = "JayScriptMobilePreview/1.0"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def _host_ok(self) -> bool:
        port = self.server.server_address[1]
        host = (self.headers.get("Host") or "").strip().lower()
        return host in {f"127.0.0.1:{port}", f"localhost:{port}"}

    def _resolve(self) -> bool:
        if not self._host_ok():
            self.send_error(403, "Forbidden host")
            return False
        target = _safe_rel_path(urlsplit(self.path).path)
        if not target or not (ROOT / target).is_file():
            self.send_error(404, "Not found")
            return False
        self.path = "/" + target
        return True

    def do_GET(self):
        if not self._resolve():
            return
        super().do_GET()

    def do_HEAD(self):
        if not self._resolve():
            return
        super().do_HEAD()

    def list_directory(self, path):
        self.send_error(404, "Not found")
        return None

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("X-JayScript-Preview", PREVIEW_MARKER)
        super().end_headers()

    def log_message(self, fmt, *args):
        pass


class PreviewServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def existing_preview_port() -> int | None:
    try:
        data = json.loads(RUNTIME_FILE.read_text(encoding="utf-8"))
        port = int(data.get("port"))
    except Exception:
        return None
    if not (1024 <= port <= 65535):
        return None
    try:
        req = urllib.request.Request(f"http://{HOST}:{port}/mobile-preview.html", method="HEAD")
        with urllib.request.urlopen(req, timeout=0.6) as res:
            if res.status == 200 and res.headers.get("X-JayScript-Preview") == PREVIEW_MARKER:
                return port
    except Exception:
        return None
    return None


def write_runtime(port: int) -> None:
    LOCAL_DIR.mkdir(parents=True, exist_ok=True)
    tmp = RUNTIME_FILE.with_name(RUNTIME_FILE.name + f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps({"port": port, "pid": os.getpid()}), encoding="utf-8")
    os.replace(tmp, RUNTIME_FILE)


def clear_runtime() -> None:
    try:
        data = json.loads(RUNTIME_FILE.read_text(encoding="utf-8"))
        if int(data.get("pid") or 0) == os.getpid():
            RUNTIME_FILE.unlink()
    except Exception:
        pass


def pick_server(start_port: int, count: int = 12):
    for port in range(start_port, start_port + count):
        try:
            return PreviewServer((HOST, port), PreviewHandler)
        except OSError:
            continue
    raise SystemExit(
        f"Could not start mobile preview (ports {start_port}-{start_port + count - 1} are busy)."
    )


def open_preview(port: int, open_browser: bool) -> None:
    url = f"http://{HOST}:{port}/"
    if open_browser:
        webbrowser.open(url)
    else:
        print(url, flush=True)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--no-browser", action="store_true", help="Print the URL without opening a browser")
    args = parser.parse_args(argv)
    open_browser = not args.no_browser

    running_port = existing_preview_port()
    if running_port:
        open_preview(running_port, open_browser)
        return 0

    server = pick_server(args.port)
    port = server.server_address[1]
    write_runtime(port)
    atexit.register(clear_runtime)
    open_preview(port, open_browser)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        clear_runtime()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
