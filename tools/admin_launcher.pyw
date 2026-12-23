"""Local-only launcher for the JayScript admin page.

Serves only admin.html, assets/, and data/ on 127.0.0.1, then opens the
default browser at the admin page. Run via pythonw.exe (no console window).
"""

import http.server
import os
import posixpath
import sys
import threading
import urllib.error
import urllib.request
import webbrowser
from urllib.parse import unquote, urlparse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOST = "127.0.0.1"
PORTS = range(8765, 8776)
ALLOWED_FILES = {"admin.html"}
ALLOWED_PREFIXES = ("assets/", "data/")


def allowed_path(url_path):
    path = posixpath.normpath(unquote(url_path or "/"))
    if path in ("/", ".", ""):
        return None
    if path.startswith("/"):
        path = path[1:]
    parts = path.split("/")
    if ".." in parts:
        return False
    if path in ALLOWED_FILES:
        return path
    return path if path.startswith(ALLOWED_PREFIXES) else False


class AdminHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def _resolve(self):
        target = allowed_path(urlparse(self.path).path)
        if target is None:
            self.send_response(302)
            self.send_header("Location", "/admin.html")
            self.end_headers()
            return None
        if target is False:
            self.send_error(404, "Not found")
            return None
        return "/" + target

    def do_GET(self):
        resolved = self._resolve()
        if resolved is None:
            return
        self.path = resolved
        super().do_GET()

    def do_HEAD(self):
        resolved = self._resolve()
        if resolved is None:
            return
        self.path = resolved
        super().do_HEAD()

    def list_directory(self, path):
        self.send_error(404, "Not found")
        return None

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass


class ReusableServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def is_admin_server(port):
    try:
        with urllib.request.urlopen(
            f"http://{HOST}:{port}/admin.html", timeout=0.5
        ) as response:
            body = response.read(512)
            return response.status == 200 and b"JayScript" in body
    except Exception:
        return False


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

    for port in PORTS:
        try:
            server = ReusableServer((HOST, port), AdminHandler)
        except OSError:
            if is_admin_server(port):
                open_admin(port, open_browser)
                return 0
            continue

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
