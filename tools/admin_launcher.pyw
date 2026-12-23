"""Local-only launcher for the JayScript admin page.

Serves the admin page, assets, data, and the local batch-upload API on
127.0.0.1. Admin API calls require a random per-launch token injected into
admin.html, and the server rejects non-local Host and Origin headers.
"""

import atexit
import hmac
import html
import http.server
import json
import mimetypes
import os
import posixpath
import re
import secrets
import sys
import threading
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path
from urllib.parse import unquote, urlparse

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import batch_service  # noqa: E402
import site_deploy  # noqa: E402

ROOT = batch_service.ROOT
LOCAL_DIR = batch_service.LOCAL_DIR
RUNTIME_FILE = batch_service.RUNTIME_FILE
HOST = "127.0.0.1"
PORTS = range(8765, 8776)
ALLOWED_FILES = {"admin.html", "index.html"}
ALLOWED_PREFIXES = ("assets/", "data/")
MAX_BODY = 2 * 1024 * 1024

CREDENTIALS = batch_service.CredentialStore()
BATCH = batch_service.BatchManager(CREDENTIALS)
DEPLOY_LOCK = threading.Lock()


def allowed_path(url_path):
    path = posixpath.normpath(unquote(url_path or "/"))
    if path in ("/", ".", ""):
        return None
    if path.startswith("/"):
        path = path[1:]
    if "\\" in path or "\x00" in path or ":" in path:
        return False
    parts = path.split("/")
    if ".." in parts:
        return False
    if path in ALLOWED_FILES:
        return path
    return path if path.startswith(ALLOWED_PREFIXES) else False


class AdminHandler(http.server.SimpleHTTPRequestHandler):
    server_version = "JayScriptLocal/1.0"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    # ---------- helpers ----------
    def _port(self):
        return self.server.server_address[1]

    def _origin_ok(self):
        host = (self.headers.get("Host") or "").strip().lower()
        port = self._port()
        return host in {f"127.0.0.1:{port}", f"localhost:{port}"}

    def _api_allowed(self):
        token = getattr(self.server, "local_token", "")
        supplied = (self.headers.get("X-JayScript-Key") or "").strip()
        if not token or not supplied or not hmac.compare_digest(token, supplied):
            return False
        port = self._port()
        allowed_origins = {f"http://127.0.0.1:{port}", f"http://localhost:{port}"}
        origin = (self.headers.get("Origin") or "").strip().lower()
        if origin and origin not in allowed_origins:
            return False
        site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
        if site and site not in ("same-origin", "none"):
            return False
        return True

    def _send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_bytes(self, status, data, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length < 0 or length > MAX_BODY:
            raise batch_service.ServiceError("Request is too large")
        raw = self.rfile.read(length) if length else b"{}"
        if not raw.strip():
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            raise batch_service.ServiceError("Invalid JSON request") from None
        return data if isinstance(data, dict) else {}

    def _serve_admin_html(self):
        try:
            text = (ROOT / "admin.html").read_text(encoding="utf-8")
        except OSError:
            self.send_error(404, "Not found")
            return
        meta = (
            '<meta name="jayscript-local-token" content="'
            + html.escape(getattr(self.server, "local_token", ""), quote=True)
            + '">'
        )
        if "</head>" in text:
            text = text.replace("</head>", f"  {meta}\n</head>", 1)
        data = text.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _handle_api(self, method):
        parsed = urlparse(self.path)
        path = parsed.path
        if not self._api_allowed():
            self._send_json(403, {"ok": False, "error": "Local admin key missing or invalid"})
            return

        try:
            if method == "GET" and path == "/api/health":
                self._send_json(200, {"ok": True})
                return

            if method == "GET" and path == "/api/batch/status":
                payload = {"ok": True}
                payload.update(BATCH.status())
                self._send_json(200, payload)
                return

            if method == "POST" and path == "/api/site/deploy":
                body = self._read_json()
                if not DEPLOY_LOCK.acquire(blocking=False):
                    raise batch_service.ServiceError("A live site deploy is already running. Wait a moment and try again.")
                try:
                    result = site_deploy.deploy_public_site(body)
                finally:
                    DEPLOY_LOCK.release()
                payload = {"ok": True}
                payload.update(result)
                self._send_json(200, payload)
                return

            if method == "POST" and path == "/api/batch/config":
                body = self._read_json()
                if body.get("clear"):
                    CREDENTIALS.clear()
                else:
                    CREDENTIALS.update(body)
                self._send_json(200, {"ok": True, "credentials": CREDENTIALS.status()})
                return

            if method == "POST" and path == "/api/batch/pick-folder":
                folder = pick_folder_dialog()
                self._send_json(200, {"ok": True, "path": folder, "cancelled": not bool(folder)})
                return

            if method == "POST" and path == "/api/batch/scan":
                body = self._read_json()
                result = batch_service.scan_folder(str(body.get("folder") or ""))
                result["ok"] = True
                self._send_json(200, result)
                return

            if method == "POST" and path == "/api/batch/jobs":
                body = self._read_json()
                job = BATCH.create_job(str(body.get("folder") or ""), body.get("entries"))
                self._send_json(200, {"ok": True, "job": job})
                return

            match = re.fullmatch(r"/api/batch/jobs/([a-z0-9-]+)", path)
            if method == "GET" and match:
                job = BATCH.load_job(match.group(1))
                self._send_json(200, {"ok": True, "job": job})
                return

            match = re.fullmatch(r"/api/batch/jobs/([a-z0-9-]+)/retry", path)
            if method == "POST" and match:
                job = BATCH.retry_job(match.group(1))
                self._send_json(200, {"ok": True, "job": job})
                return

            match = re.fullmatch(r"/api/batch/jobs/([a-z0-9-]+)/cover/(\d+)", path)
            if method == "GET" and match:
                cover_path, filename = BATCH.cover_info(match.group(1), int(match.group(2)))
                data = cover_path.read_bytes()
                mime = mimetypes.guess_type(filename)[0] or "application/octet-stream"
                self._send_bytes(200, data, mime)
                return

            self._send_json(404, {"ok": False, "error": "API route not found"})
        except batch_service.ServiceError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
        except Exception as exc:  # noqa: BLE001
            batch_service.log_error(f"API {method} {path}", exc)
            self._send_json(500, {"ok": False, "error": f"Local server error: {exc}"})

    # ---------- HTTP verbs ----------
    def do_GET(self):
        if not self._origin_ok():
            self.send_error(403, "Forbidden")
            return
        parsed = urlparse(self.path)
        if parsed.path == "/api/health":
            self._handle_api("GET")
            return
        if parsed.path.startswith("/api/"):
            self._handle_api("GET")
            return
        target = allowed_path(parsed.path)
        if target is None:
            self.send_response(302)
            self.send_header("Location", "/admin.html")
            self.end_headers()
            return
        if target is False:
            self.send_error(404, "Not found")
            return
        if target == "admin.html":
            self._serve_admin_html()
            return
        self.path = "/" + target
        super().do_GET()

    def do_POST(self):
        if not self._origin_ok():
            self._send_json(403, {"ok": False, "error": "Forbidden host"})
            return
        parsed = urlparse(self.path)
        if not parsed.path.startswith("/api/"):
            self._send_json(405, {"ok": False, "error": "Method not allowed"})
            return
        self._handle_api("POST")

    def do_HEAD(self):
        if not self._origin_ok():
            self.send_error(403, "Forbidden")
            return
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/"):
            self.send_error(405, "Method not allowed")
            return
        target = allowed_path(parsed.path)
        if target is None:
            self.send_response(302)
            self.send_header("Location", "/admin.html")
            self.end_headers()
            return
        if target is False:
            self.send_error(404, "Not found")
            return
        if target == "admin.html":
            self._serve_admin_html()
            return
        self.path = "/" + target
        super().do_HEAD()

    def do_OPTIONS(self):
        self.send_response(405)
        self.send_header("Allow", "GET, POST, HEAD")
        self.end_headers()

    def list_directory(self, path):
        self.send_error(404, "Not found")
        return None

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass


class ReusableServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def pick_folder_dialog():
    try:
        import tkinter
        from tkinter import filedialog

        root = tkinter.Tk()
        root.withdraw()
        try:
            root.attributes("-topmost", True)
        except Exception:
            pass
        initial = str(ROOT / "batch-upload") if (ROOT / "batch-upload").is_dir() else str(Path.home())
        chosen = filedialog.askdirectory(parent=root, initialdir=initial, title="Choose the skin files folder")
        root.destroy()
        return os.path.normpath(chosen) if chosen else ""
    except Exception as exc:  # noqa: BLE001
        batch_service.log_error("folder picker", exc)
        raise batch_service.ServiceError("Folder picker is unavailable. Type the folder path instead.") from None


def runtime_valid(port, token):
    try:
        req = urllib.request.Request(
            f"http://{HOST}:{port}/api/health",
            headers={"X-JayScript-Key": token},
        )
        with urllib.request.urlopen(req, timeout=0.7) as res:
            return res.status == 200
    except Exception:
        return False


def existing_server():
    data = batch_service._read_json(RUNTIME_FILE, None)
    if not isinstance(data, dict):
        return None
    port = data.get("port")
    token = str(data.get("token") or "")
    if isinstance(port, int) and token and runtime_valid(port, token):
        return port
    return None


def write_runtime(port, token):
    LOCAL_DIR.mkdir(parents=True, exist_ok=True)
    batch_service._write_json(RUNTIME_FILE, {"port": port, "token": token, "pid": os.getpid()})


def clear_runtime(token):
    data = batch_service._read_json(RUNTIME_FILE, None)
    if isinstance(data, dict) and data.get("token") == token:
        try:
            RUNTIME_FILE.unlink()
        except OSError:
            pass


def open_admin(port, open_browser):
    url = f"http://{HOST}:{port}/admin.html"
    if open_browser:
        webbrowser.open(url)
    else:
        print(url, flush=True)


def show_error(message):
    try:
        import tkinter
        from tkinter import messagebox

        root = tkinter.Tk()
        root.withdraw()
        messagebox.showerror("JayScript admin", message)
        root.destroy()
    except Exception:
        pass


def main():
    open_browser = "--no-browser" not in sys.argv
    LOCAL_DIR.mkdir(parents=True, exist_ok=True)

    running_port = existing_server()
    if running_port:
        open_admin(running_port, open_browser)
        return 0

    token = secrets.token_urlsafe(32)
    for port in PORTS:
        try:
            server = ReusableServer((HOST, port), AdminHandler)
        except OSError:
            continue
        server.local_token = token
        write_runtime(port, token)
        atexit.register(clear_runtime, token)

        def run():
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass

        threading.Thread(target=run, daemon=True).start()
        threading.Timer(0.15, open_admin, args=(port, open_browser)).start()

        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            server.shutdown()
        return 0

    show_error("Could not start the local admin server (ports 8765-8775 are busy).")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
