"""Private cloud-download signing helpers for JayScript.

The Cloudflare Worker `jayscript-downloads` verifies HMAC-SHA256 signatures on
every download URL. This module keeps the signing key encrypted for the current
Windows user (DPAPI) in `.jayscript-local/` and derives download URLs locally.

The signed URL is a destination given to SafelinkU only. It is never stored in
public site data; `data/custom-skins.json` stores only the SafelinkU gate link.
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import hashlib
import hmac
import json
import os
import sys
import threading
import urllib.error
import urllib.request
from pathlib import Path
from urllib import parse

ROOT = Path(__file__).resolve().parent.parent
LOCAL_DIR = ROOT / ".jayscript-local"
KEY_FILE = LOCAL_DIR / "cloud-downloads.bin"
MANIFEST_FILE = ROOT / "cloudflare" / "jayscript-downloads" / "manifest.json"
DEFAULT_BASE_URL = os.environ.get(
    "JAYSCRIPT_CLOUD_DOWNLOAD_BASE",
    "https://jayscript-downloads.jaylou.workers.dev",
).rstrip("/")
KINDS = ("zip", "3105")


class CloudDownloadError(Exception):
    pass


# ---------------------------------------------------------------------------
# Windows user-bound encryption (DPAPI), same scheme as the batch credential file
# ---------------------------------------------------------------------------

class _DataBlob(ctypes.Structure):
    _fields_ = [("cbData", ctypes.c_ulong), ("pbData", ctypes.POINTER(ctypes.c_char))]


def _dpapi(data: bytes, protect: bool) -> bytes:
    if os.name != "nt":
        raise RuntimeError("DPAPI is only available on Windows")
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    crypt32.CryptProtectData.restype = ctypes.c_int
    crypt32.CryptUnprotectData.restype = ctypes.c_int
    buffer = ctypes.create_string_buffer(data, len(data))
    blob_in = _DataBlob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_char)))
    blob_out = _DataBlob()
    if protect:
        ok = crypt32.CryptProtectData(
            ctypes.byref(blob_in), None, None, None, None, 0, ctypes.byref(blob_out)
        )
    else:
        ok = crypt32.CryptUnprotectData(
            ctypes.byref(blob_in), None, None, None, None, 0, ctypes.byref(blob_out)
        )
    if not ok:
        raise OSError("Windows credential encryption failed")
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        kernel32.LocalFree(blob_out.pbData)


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    value = str(text or "").strip()
    if not value or not all(ch.isalnum() or ch in "-_" for ch in value):
        raise CloudDownloadError("Invalid cloud download key")
    padded = value + "=" * (-len(value) % 4)
    try:
        return base64.urlsafe_b64decode(padded.encode("ascii"))
    except Exception:
        raise CloudDownloadError("Invalid cloud download key") from None


class KeyStore:
    """Stores the Worker signing key encrypted for this Windows user."""

    def __init__(self, path: Path = KEY_FILE):
        self.path = Path(path)
        self._lock = threading.Lock()

    def exists(self) -> bool:
        return self.load_text() is not None

    def load_text(self) -> str | None:
        with self._lock:
            return self._load_text()

    def _load_text(self) -> str | None:
        try:
            raw = self.path.read_bytes()
        except FileNotFoundError:
            return None
        if not raw:
            return None
        if raw.startswith(b"dpapi:"):
            if os.name != "nt":
                return None
            try:
                decoded = _dpapi(base64.b64decode(raw[6:]), protect=False)
                text = decoded.decode("ascii").strip()
            except Exception:
                return None
        else:
            text = raw.decode("ascii", errors="ignore").strip()
        try:
            if len(_b64url_decode(text)) != 32:
                return None
        except CloudDownloadError:
            return None
        return text

    def load_bytes(self) -> bytes:
        text = self.load_text()
        if not text:
            raise CloudDownloadError(
                "Cloud download signing key is missing on this PC. Run the cloud setup first."
            )
        return _b64url_decode(text)

    def create(self, *, rotate: bool = False) -> str:
        with self._lock:
            if not rotate:
                existing = self._load_text()
                if existing:
                    return existing
            text = _b64url_encode(os.urandom(32))
            payload = text.encode("ascii")
            self.path.parent.mkdir(parents=True, exist_ok=True)
            if os.name == "nt":
                blob = b"dpapi:" + base64.b64encode(_dpapi(payload, protect=True))
                mode = None
            else:
                blob = payload
                mode = 0o600
            tmp = self.path.with_name(f"{self.path.name}.{os.getpid()}.tmp")
            tmp.write_bytes(blob)
            if mode is not None:
                try:
                    os.chmod(tmp, mode)
                except OSError:
                    pass
            os.replace(tmp, self.path)
            return text

    def clear(self) -> None:
        with self._lock:
            try:
                self.path.unlink()
            except FileNotFoundError:
                pass


DEFAULT_KEYSTORE = KeyStore()


def load_manifest(path: Path = MANIFEST_FILE) -> dict:
    try:
        payload = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise CloudDownloadError(
            "Cloud download manifest is missing. Run tools/build_cloud_manifest.py first."
        ) from None
    except Exception as exc:
        raise CloudDownloadError(f"Cloud download manifest is unreadable: {exc}") from None
    items = payload.get("items") if isinstance(payload, dict) else None
    if not isinstance(items, dict):
        raise CloudDownloadError("Cloud download manifest is invalid")
    return payload


def has_asset(skin_id: str, manifest: dict | None = None) -> bool:
    data = manifest if manifest is not None else load_manifest()
    return skin_id in (data.get("items") or {})


def base_url(override: str | None = None) -> str:
    return str(override or DEFAULT_BASE_URL).strip().rstrip("/")


def signature(skin_id: str, kind: str, key_bytes: bytes | None = None) -> str:
    if kind not in KINDS:
        raise CloudDownloadError("Unknown download kind")
    if not skin_id or not all(ch.isalnum() or ch == "-" for ch in skin_id):
        raise CloudDownloadError("Invalid skin id for cloud download")
    key = key_bytes if key_bytes is not None else DEFAULT_KEYSTORE.load_bytes()
    message = f"v1|{skin_id}|{kind}".encode("ascii")
    return _b64url_encode(hmac.new(key, message, hashlib.sha256).digest())


def signed_url(
    skin_id: str,
    kind: str,
    *,
    base: str | None = None,
    key_bytes: bytes | None = None,
    manifest: dict | None = None,
) -> str:
    data = manifest if manifest is not None else load_manifest()
    if not has_asset(skin_id, data):
        raise CloudDownloadError("That skin is not in the cloud download manifest")
    sig = signature(skin_id, kind, key_bytes=key_bytes)
    return f"{base_url(base)}/f/{parse.quote(skin_id)}/{sig}.{kind}"


def check_url(url: str, *, timeout: int = 25) -> tuple[int, int | None]:
    req = urllib.request.Request(
        url,
        method="HEAD",
        headers={"User-Agent": "JayScript-cloud-check"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            length = res.headers.get("Content-Length")
            return res.status, int(length) if length and length.isdigit() else None
    except urllib.error.HTTPError as exc:
        return exc.code, None


def _cmd_keygen(args) -> int:
    existed = DEFAULT_KEYSTORE.exists()
    key_text = DEFAULT_KEYSTORE.create(rotate=args.rotate)
    print(json.dumps({
        "ok": True,
        "created": not existed or bool(args.rotate),
        "rotated": bool(args.rotate and existed),
        "key": key_text if args.show else None,
    }))
    return 0


def _cmd_status(_args) -> int:
    manifest = None
    error = None
    try:
        manifest = load_manifest()
    except CloudDownloadError as exc:
        error = str(exc)
    print(json.dumps({
        "ok": not error and DEFAULT_KEYSTORE.exists(),
        "keySaved": DEFAULT_KEYSTORE.exists(),
        "manifest": None if manifest is None else {
            "count": len(manifest.get("items") or {}),
            "generatedAt": manifest.get("generatedAt"),
        },
        "baseUrl": base_url(),
        "error": error,
    }, indent=2))
    return 0 if not error else 1


def _cmd_sign(args) -> int:
    url = signed_url(args.skin_id, args.kind)
    print(url)
    return 0


def _cmd_check(args) -> int:
    manifest = load_manifest()
    items = list((manifest.get("items") or {}).keys())
    if not items:
        raise CloudDownloadError("Cloud manifest is empty")
    skin_id = args.skin_id or items[0]
    out = {}
    for kind in KINDS:
        if kind == "3105" and args.package_only:
            pass
        url = signed_url(skin_id, kind, manifest=manifest)
        status, length = check_url(url)
        out[kind] = {"skinId": skin_id, "status": status, "contentLength": length}
    # Unsigned request must be rejected without revealing whether the file exists.
    bogus = signature(skin_id, "zip", key_bytes=b"\x00" * 32)
    status, _ = check_url(f"{base_url()}/f/{parse.quote(skin_id)}/{bogus}.zip")
    out["unsigned"] = {"status": status}
    print(json.dumps(out, indent=2))
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_key = sub.add_parser("keygen", help="Create the local signing key (printed only with --show)")
    p_key.add_argument("--rotate", action="store_true", help="Replace the key (invalidates old signed URLs)")
    p_key.add_argument("--show", action="store_true", help="Print the key so it can be set as a Worker secret")
    p_key.set_defaults(func=_cmd_keygen)

    p_status = sub.add_parser("status", help="Show local cloud download setup status")
    p_status.set_defaults(func=_cmd_status)

    p_sign = sub.add_parser("sign", help="Print a signed download URL (treat as private)")
    p_sign.add_argument("skin_id")
    p_sign.add_argument("kind", choices=KINDS)
    p_sign.set_defaults(func=_cmd_sign)

    p_check = sub.add_parser("check", help="Verify the deployed Worker accepts signed URLs and rejects bad ones")
    p_check.add_argument("--skin-id")
    p_check.add_argument("--package-only", action="store_true", help=argparse.SUPPRESS)
    p_check.set_defaults(func=_cmd_check)

    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except CloudDownloadError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
