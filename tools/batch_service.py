"""Local batch upload service for the JayScript admin.

Uploads ZIP + 3105 pairs to MediaFire, creates SafelinkU gate links, and
returns results that the local admin can apply and publish. Credentials are
stored encrypted for the current Windows user (DPAPI) in .jayscript-local/.
"""

from __future__ import annotations

import base64
import ctypes
import hashlib
import json
import os
import random
import re
import string
import struct
import sys
import threading
import time
import traceback
import unicodedata
import zlib
from datetime import datetime, timezone
from http.client import HTTPException
from pathlib import Path
from urllib import error, parse, request

ROOT = Path(__file__).resolve().parent.parent
LOCAL_DIR = ROOT / ".jayscript-local"
JOBS_DIR = LOCAL_DIR / "jobs"
RUNTIME_FILE = LOCAL_DIR / "runtime.json"
CRED_FILE = LOCAL_DIR / "credentials.bin"
LOG_FILE = LOCAL_DIR / "batch.log"
CATALOG_FILE = ROOT / "data" / "catalog.json"
CUSTOM_FILE = ROOT / "data" / "custom-skins.json"

MEDIAFIRE_API = os.environ.get(
    "JAYSCRIPT_MEDIAFIRE_API", "https://www.mediafire.com/api/1.5"
).rstrip("/")
SAFELINKU_API = os.environ.get(
    "JAYSCRIPT_SAFELINKU_API", "https://safelinku.com/api/v1/links"
)

CRED_FIELDS = (
    "safelinkuToken",
    "mediafireEmail",
    "mediafirePassword",
    "mediafireAppId",
    "mediafireApiKey",
)
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".avif"}
COVER_NAMES = {"cover", "thumb", "thumbnail", "poster", "splash", "folder", "art"}
SKIP_DIRS = {".git", ".jayscript-local", "node_modules", "__pycache__"}
MAX_SCAN_ENTRIES = 500
SF_MIN_INTERVAL = 1.15  # stay well below ~60 requests/minute


class ServiceError(Exception):
    """Friendly error shown in the admin UI."""


class FatalServiceError(ServiceError):
    """Auth/config problem that stops the whole batch."""


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def log_error(context: str, exc: BaseException) -> None:
    try:
        LOCAL_DIR.mkdir(parents=True, exist_ok=True)
        stamp = now_iso()
        with LOG_FILE.open("a", encoding="utf-8") as handle:
            handle.write(f"\n[{stamp}] {context}\n")
            handle.write("".join(traceback.format_exception(type(exc), exc, exc.__traceback__)))
    except Exception:
        pass


def _write_json(path: Path, payload) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    data = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    tmp.write_text(data, encoding="utf-8")
    for attempt in range(5):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt == 4:
                raise
            time.sleep(0.05)


def _read_json(path: Path, fallback=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return fallback


# ---------------------------------------------------------------------------
# DPAPI credential storage (Windows user-bound encryption)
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


class CredentialStore:
    def __init__(self, path: Path = CRED_FILE):
        self.path = Path(path)
        self._lock = threading.Lock()

    def load(self) -> dict:
        with self._lock:
            return self._load()

    def _load(self) -> dict:
        try:
            raw = self.path.read_bytes()
        except FileNotFoundError:
            return {}
        if not raw:
            return {}
        if raw.startswith(b"dpapi:"):
            if os.name != "nt":
                return {}
            try:
                decoded = _dpapi(base64.b64decode(raw[6:]), protect=False)
                data = json.loads(decoded.decode("utf-8"))
                return {k: str(data.get(k) or "") for k in CRED_FIELDS}
            except Exception as exc:
                log_error("credential decrypt", exc)
                return {}
        try:
            data = json.loads(raw.decode("utf-8"))
            return {k: str(data.get(k) or "") for k in CRED_FIELDS}
        except Exception:
            return {}

    def save(self, data: dict) -> None:
        clean = {k: str(data.get(k) or "").strip() for k in CRED_FIELDS}
        payload = json.dumps(clean, ensure_ascii=True).encode("utf-8")
        with self._lock:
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

    def update(self, patch: dict) -> dict:
        current = self.load()
        for key in CRED_FIELDS:
            value = patch.get(key)
            if value is not None and str(value).strip():
                current[key] = str(value).strip()
        self.save(current)
        return current

    def clear(self) -> None:
        with self._lock:
            try:
                self.path.unlink()
            except FileNotFoundError:
                pass

    def status(self) -> dict:
        data = self.load()
        return {
            "safelinku": bool(data.get("safelinkuToken")),
            "mediafire": all(
                data.get(k)
                for k in ("mediafireEmail", "mediafirePassword", "mediafireAppId", "mediafireApiKey")
            ),
            "mediafireEmail": data.get("mediafireEmail", ""),
        }


# ---------------------------------------------------------------------------
# MediaFire Core API 1.5 client
# ---------------------------------------------------------------------------

class MediaFireError(ServiceError):
    def __init__(self, message: str, code=None, status: int | None = None):
        super().__init__(message)
        self.code = str(code) if code not in (None, "") else ""
        self.status = status


class MediaFireFatal(FatalServiceError):
    pass


MEDIAFIRE_LOGIN_FATAL_CODES = {"102", "103", "107", "108", "109", "127", "145", "146"}
MEDIAFIRE_SESSION_CODES = {"104", "105", "127", "215"}


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _write_stored_zip(source: Path, entry_name: str, dest: Path) -> None:
    """Wrap one .3105 file in a stored (uncompressed) ZIP.

    Mirrors the Jaycole site's download route: the 3105 package is already a
    compressed envelope, so the archive stores it byte-for-byte with a real
    CRC in the local and central headers.
    """
    try:
        info = source.stat()
    except OSError as exc:
        raise ServiceError(f"Could not read {source.name}: {exc}") from None
    if not info.st_size or info.st_size > 0xFFFFFFFF:
        raise ServiceError(f"{source.name} is empty or too large for a ZIP")
    name = entry_name.encode("utf-8")
    size = info.st_size
    mtime = datetime.fromtimestamp(info.st_mtime)
    year = max(1980, mtime.year)
    dos_time = (mtime.hour << 11) | (mtime.minute << 5) | (mtime.second // 2)
    dos_date = ((year - 1980) << 9) | (mtime.month << 5) | mtime.day
    local_header = struct.pack(
        "<IHHHHHIIIHH",
        0x04034B50,
        20,
        0x0800,
        0,
        dos_time,
        dos_date,
        0,
        size,
        size,
        len(name),
        0,
    )
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        with source.open("rb") as src, dest.open("wb") as out:
            out.write(local_header)
            out.write(name)
            checksum = 0
            written = 0
            while True:
                chunk = src.read(1024 * 1024)
                if not chunk:
                    break
                checksum = zlib.crc32(chunk, checksum)
                out.write(chunk)
                written += len(chunk)
            checksum &= 0xFFFFFFFF
            if written != size:
                raise ServiceError(f"{source.name} changed while building the ZIP")
            # The local header CRC is known now that the bytes are written.
            out.seek(14)
            out.write(struct.pack("<I", checksum))
            out.seek(0, 2)
            central_offset = out.tell()
            central = (
                struct.pack(
                    "<IHHHHHHIIIHHHHHII",
                    0x02014B50,
                    0x031E,
                    20,
                    0x0800,
                    0,
                    dos_time,
                    dos_date,
                    checksum,
                    size,
                    size,
                    len(name),
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                )
                + name
            )
            out.write(central)
            out.write(
                struct.pack(
                    "<IHHHHIIH",
                    0x06054B50,
                    0,
                    0,
                    1,
                    1,
                    len(central),
                    central_offset,
                    0,
                )
            )
    except OSError as exc:
        try:
            dest.unlink(missing_ok=True)
        except OSError:
            pass
        raise ServiceError(f"Could not build ZIP for {source.name}: {exc}") from None


def _decode_bitmap(bitmap: dict) -> list[bool]:
    result: list[bool] = []
    if not isinstance(bitmap, dict):
        return result
    words = bitmap.get("words") or []
    if isinstance(words, (str, int)):
        words = [words]
    for index, word in enumerate(words):
        try:
            number = int(word)
        except (TypeError, ValueError):
            number = 0
        for bit in range(16):
            result.append(bool(number & (1 << bit)))
    return result


class MediaFireClient:
    def __init__(self, email: str, password: str, app_id: str, api_key: str):
        self.email = email
        self.password = password
        self.app_id = str(app_id)
        self.api_key = str(api_key)
        self.session_token = ""
        self.secret_key = 0
        self.time = ""
        self._api_path = parse.urlparse(MEDIAFIRE_API).path.rstrip("/") or "/api/1.5"

    def _http(self, url: str, *, data: bytes | None = None, headers: dict | None = None, timeout: int = 180):
        req = request.Request(
            url,
            data=data,
            headers=headers or {},
            method="POST" if data is not None else "GET",
        )
        try:
            with request.urlopen(req, timeout=timeout) as res:
                raw = res.read()
        except error.HTTPError as exc:
            raw = exc.read()
            try:
                payload = json.loads(raw.decode("utf-8", errors="replace"))
            except json.JSONDecodeError:
                payload = None
            if isinstance(payload, dict):
                resp = payload.get("response", payload)
                if not isinstance(resp, dict):
                    resp = {}
                message = resp.get("message") or payload.get("message") or f"HTTP {exc.code}"
                code = resp.get("error") or payload.get("error") or exc.code
                raise MediaFireError(
                    f"MediaFire error {code}: {message}", code=code, status=exc.code
                ) from None
            raise MediaFireError(
                f"MediaFire request failed (HTTP {exc.code})", status=exc.code
            ) from None
        except (error.URLError, OSError, HTTPException) as exc:
            reason = getattr(exc, "reason", exc)
            raise MediaFireError(f"MediaFire connection failed: {reason}") from None
        try:
            return json.loads(raw.decode("utf-8", errors="replace"))
        except json.JSONDecodeError:
            raise MediaFireError("MediaFire returned an unreadable response") from None

    def login(self) -> dict:
        signature = hashlib.sha1(
            (self.email + self.password + self.app_id + self.api_key).encode("utf-8")
        ).hexdigest()
        query = parse.urlencode(
            {
                "email": self.email,
                "password": self.password,
                "application_id": self.app_id,
                "signature": signature,
                "token_version": "2",
                "response_format": "json",
            }
        )
        try:
            payload = self._http(f"{MEDIAFIRE_API}/user/get_session_token.php?{query}", timeout=60)
        except MediaFireError as exc:
            if exc.code in MEDIAFIRE_LOGIN_FATAL_CODES:
                raise MediaFireFatal(
                    "MediaFire rejected the credentials or app keys. Check email, password, app ID and API key."
                ) from None
            raise
        resp = payload.get("response", payload) if isinstance(payload, dict) else {}
        if str(resp.get("result")) != "Success":
            code = str(resp.get("error") or "login")
            message = resp.get("message") or "MediaFire login failed"
            if code in MEDIAFIRE_LOGIN_FATAL_CODES:
                raise MediaFireFatal(
                    "MediaFire rejected the credentials or app keys. Check email, password, app ID and API key."
                )
            raise MediaFireError(f"MediaFire login failed ({code}): {message}", code=code)
        self.session_token = str(resp.get("session_token") or "")
        self.secret_key = int(resp.get("secret_key") or 0)
        self.time = str(resp.get("time") or "")
        if not self.session_token or not self.secret_key or not self.time:
            raise MediaFireFatal("MediaFire login response was incomplete")
        return resp

    def _call(
        self,
        path: str,
        params: dict | None = None,
        *,
        body: bytes | None = None,
        headers: dict | None = None,
        timeout: int = 180,
    ) -> dict:
        if not self.session_token:
            self.login()
        for attempt in range(2):
            query_items = [("session_token", self.session_token)]
            for key, value in (params or {}).items():
                if value is not None:
                    query_items.append((key, str(value)))
            query_items.append(("response_format", "json"))
            query = parse.urlencode(query_items)
            uri = f"{self._api_path}/{path}?{query}"
            signature = hashlib.md5(
                f"{self.secret_key % 256}{self.time}{uri}".encode("utf-8")
            ).hexdigest()
            url = f"{MEDIAFIRE_API}/{path}?{query}&signature={signature}"
            send_headers = dict(headers or {})
            if body is not None:
                send_headers.setdefault("Content-Type", "application/octet-stream")
                send_headers["Content-Length"] = str(len(body))
            try:
                payload = self._http(url, data=body, headers=send_headers, timeout=timeout)
            except MediaFireError as exc:
                if attempt == 0 and (
                    exc.code in MEDIAFIRE_SESSION_CODES or "session" in str(exc).lower()
                ):
                    self.login()
                    continue
                raise
            resp = payload.get("response", payload) if isinstance(payload, dict) else {}
            if isinstance(resp, dict) and str(resp.get("new_key", "")).lower() == "yes":
                self.secret_key = (self.secret_key * 16807) % 2147483647
            if isinstance(resp, dict) and str(resp.get("result")) == "Success":
                return resp
            code = str(resp.get("error")) if isinstance(resp, dict) and resp.get("error") is not None else ""
            message = resp.get("message") if isinstance(resp, dict) else None
            session_problem = code in MEDIAFIRE_SESSION_CODES or "session" in str(message or "").lower()
            if session_problem and attempt == 0:
                self.login()
                continue
            if session_problem:
                raise MediaFireError("MediaFire session expired. Try again.", code=code)
            raise MediaFireError(
                f"MediaFire error {code or ''}: {message or 'request failed'}".strip(), code=code
            )
        raise MediaFireError("MediaFire request failed")

    def _poll_upload(self, upload_key: str, timeout: int = 900) -> dict:
        deadline = time.time() + timeout
        last_status = ""
        while time.time() < deadline:
            resp = self._call("upload/poll_upload.php", {"key": upload_key})
            items = resp.get("douploads")
            if isinstance(items, list):
                item = next((x for x in items if isinstance(x, dict) and str(x.get("key")) == str(upload_key)), None)
                if item is None and items:
                    item = items[0] if isinstance(items[0], dict) else {}
            else:
                item = resp.get("doupload") if isinstance(resp.get("doupload"), dict) else resp
            item = item or {}
            fileerror = item.get("fileerror")
            if fileerror not in (None, "", "0", 0):
                raise MediaFireError(f"MediaFire could not process the upload (error {fileerror})")
            status = str(item.get("status") or "")
            last_status = status
            quickkey = str(item.get("quickkey") or "")
            if quickkey and status in ("99", "4", ""):
                return item
            if status == "99":
                raise MediaFireError("MediaFire finished without a file key")
            time.sleep(1.5)
        raise MediaFireError("MediaFire upload timed out while processing")

    def _upload_simple(self, path: Path, filename: str) -> dict:
        size = path.stat().st_size
        sha = _sha256_file(path)
        body = path.read_bytes()
        headers = {
            "Content-Type": "application/octet-stream",
            "x-filename": filename,
            "x-filesize": str(size),
            "x-filehash": sha,
        }
        resp = self._call(
            "upload/simple.php",
            {"action_on_duplicate": "keep"},
            body=body,
            headers=headers,
            timeout=900,
        )
        doupload = resp.get("doupload") if isinstance(resp.get("doupload"), dict) else {}
        if str(doupload.get("result", "0")) not in ("0", "None", ""):
            raise MediaFireError(f"MediaFire rejected the upload (code {doupload.get('result')})")
        upload_key = str(doupload.get("key") or "")
        if not upload_key:
            raise MediaFireError("MediaFire did not return an upload key")
        return self._poll_upload(upload_key)

    def _upload_resumable(self, path: Path, filename: str) -> dict:
        size = path.stat().st_size
        sha = _sha256_file(path)
        resp = self._call(
            "upload/check.php",
            {"filename": filename, "hash": sha, "size": size, "resumable": "yes"},
            timeout=120,
        )
        info = resp.get("resumable_upload") if isinstance(resp.get("resumable_upload"), dict) else {}
        number_of_units = int(info.get("number_of_units") or info.get("number_of_chunks") or 0)
        unit_size = int(info.get("unit_size") or (4 * 1024 * 1024))
        if not info or number_of_units <= 0 or unit_size <= 0:
            raise MediaFireError("MediaFire could not start a resumable upload")
        upload_key = str(info.get("upload_key") or "")
        done = _decode_bitmap(info.get("bitmap") or {})
        with path.open("rb") as handle:
            for unit_id in range(number_of_units):
                if unit_id < len(done) and done[unit_id]:
                    continue
                handle.seek(unit_id * unit_size)
                chunk = handle.read(unit_size)
                if not chunk:
                    continue
                headers = {
                    "Content-Type": "application/octet-stream",
                    "x-filename": filename,
                    "x-filesize": str(size),
                    "x-filehash": sha,
                    "x-unit-hash": hashlib.sha256(chunk).hexdigest(),
                    "x-unit-id": str(unit_id),
                    "x-unit-size": str(len(chunk)),
                }
                chunk_resp = self._call(
                    "upload/resumable.php",
                    {"action_on_duplicate": "keep"},
                    body=chunk,
                    headers=headers,
                    timeout=600,
                )
                doupload = chunk_resp.get("doupload") if isinstance(chunk_resp.get("doupload"), dict) else {}
                result_code = str(doupload.get("result", "0"))
                if result_code not in ("0", "None", ""):
                    raise MediaFireError(f"MediaFire chunk upload failed (code {result_code})")
                upload_key = str(doupload.get("key") or upload_key)
                new_info = chunk_resp.get("resumable_upload")
                if isinstance(new_info, dict) and new_info.get("bitmap"):
                    done = _decode_bitmap(new_info["bitmap"])
        if not upload_key:
            raise MediaFireError("MediaFire did not return an upload key")
        return self._poll_upload(upload_key)

    def upload_file(self, path: Path, filename: str) -> dict:
        if not path.is_file():
            raise MediaFireError(f"File not found: {path.name}")
        size = path.stat().st_size
        if size == 0:
            raise MediaFireError(f"{path.name} is empty")
        if size <= 20 * 1024 * 1024:
            item = self._upload_simple(path, filename)
        else:
            try:
                item = self._upload_resumable(path, filename)
            except MediaFireError:
                item = self._upload_simple(path, filename)
        quickkey = str(item.get("quickkey") or "")
        if not quickkey:
            raise MediaFireError("MediaFire finished without a file key")
        return {"quickkey": quickkey, "url": self.get_download_url(quickkey, filename)}

    @staticmethod
    def _pick_normal_download(links, quickkey: str = "") -> str:
        if isinstance(links, dict):
            return str(links.get("normal_download") or "")
        if isinstance(links, list):
            candidates = [item for item in links if isinstance(item, dict)]
            for item in candidates:
                if quickkey and str(item.get("quickkey") or "") == str(quickkey):
                    url = str(item.get("normal_download") or "")
                    if url:
                        return url
            for item in candidates:
                url = str(item.get("normal_download") or "")
                if url:
                    return url
        return ""

    def get_download_url(self, quickkey: str, filename: str) -> str:
        resp = self._call(
            "file/get_links.php", {"quick_key": quickkey, "link_type": "normal_download"}, timeout=60
        )
        url = self._pick_normal_download(resp.get("links"), quickkey)
        if not url:
            info = self._call("file/get_info.php", {"quick_key": quickkey}, timeout=60)
            finfo = info.get("file_info") if isinstance(info.get("file_info"), dict) else {}
            url = self._pick_normal_download(finfo.get("links"), quickkey)
        url = url.strip()
        if url.startswith("http://"):
            url = "https://" + url[7:]
        if not url:
            url = f"https://www.mediafire.com/file/{quickkey}/{parse.quote(filename)}"
        if not url.startswith("https://"):
            raise MediaFireError("MediaFire returned an invalid download link")
        return url


# ---------------------------------------------------------------------------
# SafelinkU API client
# ---------------------------------------------------------------------------

class SafelinkuError(ServiceError):
    pass


class SafelinkuFatal(FatalServiceError):
    pass


def _extract_short_url(payload) -> str:
    if not isinstance(payload, dict):
        return ""
    for key in ("url", "shortlink", "short_url", "shortLink", "link"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip().startswith(("http://", "https://")):
            return value.strip()
    for key in ("data", "result", "response"):
        nested = payload.get(key)
        if isinstance(nested, dict):
            found = _extract_short_url(nested)
            if found:
                return found
    return ""


class SafelinkuClient:
    def __init__(self, token: str):
        self.token = (token or "").strip()
        self._last_request = 0.0

    def create_link(self, target_url: str, alias: str | None = None) -> str:
        if not self.token:
            raise SafelinkuFatal("SafelinkU API token is missing")
        current_alias = alias
        last_error = "SafelinkU request failed"
        for attempt in range(5):
            wait = SF_MIN_INTERVAL - (time.time() - self._last_request)
            if wait > 0:
                time.sleep(wait)
            payload = {"url": target_url, "passcode": ""}
            if current_alias:
                payload["alias"] = current_alias
            req = request.Request(
                SAFELINKU_API,
                data=json.dumps(payload).encode("utf-8"),
                headers={
                    "Authorization": f"Bearer {self.token}",
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
                method="POST",
            )
            self._last_request = time.time()
            status = 0
            body_text = ""
            try:
                with request.urlopen(req, timeout=60) as res:
                    status = res.status
                    body_text = res.read().decode("utf-8", errors="replace")
            except error.HTTPError as exc:
                status = exc.code
                body_text = exc.read().decode("utf-8", errors="replace")
            except (error.URLError, OSError, HTTPException) as exc:
                reason = getattr(exc, "reason", exc)
                last_error = f"Could not reach SafelinkU: {reason}"
                time.sleep(3 * (attempt + 1))
                continue

            data = None
            try:
                data = json.loads(body_text) if body_text else {}
            except json.JSONDecodeError:
                data = None

            if 200 <= status < 300:
                url = _extract_short_url(data)
                if url:
                    if url.startswith("http://"):
                        url = "https://" + url[7:]
                    return url
                if current_alias:
                    current_alias = None
                    last_error = "SafelinkU did not return a link"
                    continue
                last_error = "SafelinkU did not return a link"
                break

            message = ""
            if isinstance(data, dict):
                message = str(data.get("message") or data.get("error") or "")
            if status in (401, 403):
                raise SafelinkuFatal("SafelinkU rejected the API token. Re-copy it from Tools > Developer API.")
            if status == 429:
                retry_after = 5 * (attempt + 1)
                time.sleep(retry_after)
                last_error = "SafelinkU rate limit reached"
                continue
            if status in (400, 409, 422) and current_alias:
                # The alias may already be taken; let SafelinkU generate one.
                current_alias = None
                last_error = message or "SafelinkU alias rejected"
                continue
            if status >= 500:
                last_error = f"SafelinkU server error ({status})"
                time.sleep(2 * (attempt + 1))
                continue
            last_error = f"SafelinkU error ({status}): {message or 'request rejected'}"
            break
        raise SafelinkuError(last_error)


# ---------------------------------------------------------------------------
# Catalog matching and folder scanning
# ---------------------------------------------------------------------------

def _ascii(text: str) -> str:
    return unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode("ascii")


def norm_key(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", _ascii(text).lower()).strip("-")


def slugify(text: str, limit: int = 48) -> str:
    value = norm_key(text)
    if len(value) > limit:
        value = value[:limit].rstrip("-")
    return value or "skin"


def prettify(key: str) -> str:
    small = {"of", "the", "and", "a", "an", "in", "on", "for", "to", "vs", "x"}
    words = [word for word in norm_key(key).split("-") if word]
    if not words:
        return "Untitled skin"
    formated = []
    for index, word in enumerate(words):
        if index == 0 or word not in small:
            formated.append(word[:1].upper() + word[1:])
        else:
            formated.append(word)
    return " ".join(formated)[:80]


def _load_catalog() -> dict:
    data = _read_json(CATALOG_FILE)
    if not isinstance(data, dict) or not isinstance(data.get("skins"), list):
        raise ServiceError("Could not read data/catalog.json")
    return data


class CatalogIndex:
    def __init__(self, catalog: dict):
        self.catalog = catalog
        self.heroes = [h for h in catalog.get("heroes", []) if isinstance(h, dict) and h.get("id")]
        self.hero_by_id = {h["id"]: h for h in self.heroes}
        self.hero_by_name = {norm_key(h.get("name") or h["id"]): h for h in self.heroes}
        self.skin_by_id = {s["id"]: s for s in catalog.get("skins", []) if isinstance(s, dict) and s.get("id")}
        self.existing_by_key: dict[str, dict] = {}
        self.skins_by_name: dict[str, list[dict]] = {}
        for skin in self.skin_by_id.values():
            hero_name = skin.get("heroName") or skin.get("hero") or ""
            full_key = norm_key(f"{hero_name} {skin.get('name') or ''}")
            for key in {full_key, norm_key(skin["id"])}:
                if key:
                    self.existing_by_key.setdefault(key, skin)
            name_key = norm_key(skin.get("name") or "")
            if name_key:
                self.skins_by_name.setdefault(name_key, []).append(skin)
        hero_keys = []
        for hero in self.heroes:
            for key in {norm_key(hero.get("name") or ""), norm_key(hero["id"])}:
                if key:
                    hero_keys.append((key, hero))
        self.hero_prefixes = sorted(hero_keys, key=lambda item: len(item[0]), reverse=True)
        self.custom_ids = set()
        custom = _read_json(CUSTOM_FILE, {})
        if isinstance(custom, dict) and isinstance(custom.get("skins"), list):
            for skin in custom["skins"]:
                if isinstance(skin, dict) and skin.get("id"):
                    self.custom_ids.add(str(skin["id"]))

    def find_hero(self, value: str):
        key = norm_key(value)
        if not key:
            return None
        return self.hero_by_id.get(key) or self.hero_by_name.get(key)

    def has_hero_prefix(self, raw_key: str) -> bool:
        key = norm_key(raw_key)
        if not key:
            return False
        for hkey, _ in self.hero_prefixes:
            if key == hkey or key.startswith(hkey + "-"):
                return True
        return False

    def match_key(self, raw_key: str) -> dict:
        key = norm_key(raw_key)
        info = {
            "mode": "custom",
            "targetId": None,
            "hero": None,
            "heroName": "",
            "name": prettify(key),
            "rarity": "Skin",
            "tier": None,
            "release": None,
            "img": None,
            "pal": None,
            "matchScore": 0,
            "warnings": [],
        }
        if not key:
            info["warnings"].append("Empty file name")
            return info

        existing = self.existing_by_key.get(key)
        if existing:
            return self._from_existing(existing)

        hero = None
        rest = ""
        for hkey, candidate in self.hero_prefixes:
            if key == hkey:
                hero, rest = candidate, ""
                break
            if key.startswith(hkey + "-"):
                hero, rest = candidate, key[len(hkey) + 1 :]
                break
        if hero:
            info["hero"] = hero["id"]
            info["heroName"] = hero.get("name") or hero["id"]
            combined = norm_key(f"{info['heroName']} {rest}")
            existing = self.existing_by_key.get(combined)
            if existing:
                return self._from_existing(existing)
            if rest:
                info["name"] = prettify(rest)
                info["matchScore"] = 2
            else:
                info["name"] = prettify(key)
                info["warnings"].append("Add a skin name")
                info["matchScore"] = 1
            return info

        # Try matching a catalog skin name without the hero prefix.
        if key in self.skins_by_name and len(self.skins_by_name[key]) == 1:
            return self._from_existing(self.skins_by_name[key][0])
        suffix_matches = []
        for name_key, skins in self.skins_by_name.items():
            if key.endswith("-" + name_key) or key == name_key:
                suffix_matches.extend(skins)
        unique = {s["id"]: s for s in suffix_matches}
        if len(unique) == 1:
            return self._from_existing(next(iter(unique.values())))

        info["warnings"].append("Choose a hero")
        return info

    @staticmethod
    def _from_existing(skin: dict) -> dict:
        return {
            "mode": "existing",
            "targetId": skin["id"],
            "hero": skin.get("hero"),
            "heroName": skin.get("heroName") or skin.get("hero") or "",
            "name": skin.get("name") or "Untitled skin",
            "rarity": skin.get("rarity") or "Skin",
            "tier": skin.get("tier") or None,
            "release": skin.get("release") or None,
            "img": skin.get("img") or None,
            "pal": skin.get("pal") or None,
            "matchScore": 3,
            "warnings": [],
        }

    def make_custom_id(self, hero_id: str, name: str, taken: set[str]) -> str:
        base = f"custom-{slugify(hero_id, 24)}-{slugify(name, 40)}"
        candidate = base
        n = 2
        while candidate in self.skin_by_id or candidate in taken:
            candidate = f"{base}-{n}"
            n += 1
        taken.add(candidate)
        return candidate


def _safe_rel_file(root: Path, rel: str) -> Path:
    if not rel or not isinstance(rel, str):
        raise ServiceError("Missing file path")
    candidate = (root / rel).resolve()
    try:
        candidate.relative_to(root)
    except ValueError:
        raise ServiceError("File path escapes the selected folder") from None
    if not candidate.is_file():
        raise ServiceError(f"File not found: {rel}")
    return candidate


def _strip_kind_suffix(stem: str, kind: str) -> str:
    if kind == "zip":
        return re.sub(r"(?i)[\s_-]*(zip|pack)$", "", stem)
    return re.sub(r"(?i)[\s_-]*3105$", "", stem)


def _pick_cover(dir_path: Path, files: list[Path], keys: list[str], allow_generic: bool = False):
    images = [f for f in files if f.suffix.lower() in IMAGE_EXTS and not f.name.startswith(".")]
    if not images:
        return None
    key_set = {k for k in keys if k}
    for image in images:
        if norm_key(image.stem) in key_set:
            return image
    if allow_generic:
        for image in images:
            if norm_key(image.stem) in COVER_NAMES:
                return image
        if len(images) == 1:
            return images[0]
    return None


def _scan_auto(root: Path, index: CatalogIndex):
    entries = []
    warnings = []
    taken = set()
    warnings_count = 0

    def add_entry(
        key: str,
        dir_path: Path,
        zip_path: Path,
        v3105_path: Path,
        files: list[Path],
        allow_generic_cover: bool = False,
    ):
        nonlocal warnings_count
        if len(entries) >= MAX_SCAN_ENTRIES:
            raise ServiceError(f"Folder has more than {MAX_SCAN_ENTRIES} skins. Split it into smaller batches.")
        match = index.match_key(key)
        cover = _pick_cover(
            dir_path,
            files,
            [key, norm_key(zip_path.stem), norm_key(v3105_path.stem)],
            allow_generic_cover,
        )
        rel = lambda p: p.relative_to(root).as_posix()
        entry = {
            "key": slugify(key),
            "mode": match["mode"],
            "targetId": match["targetId"],
            "customId": None,
            "hero": match["hero"],
            "heroName": match["heroName"],
            "name": match["name"],
            "rarity": match["rarity"],
            "tier": match["tier"],
            "release": match["release"],
            "img": match["img"],
            "pal": match["pal"],
            "zip": rel(zip_path),
            "3105": rel(v3105_path),
            "cover": rel(cover) if cover else None,
            "zipName": zip_path.name,
            "v3105Name": v3105_path.name,
            "coverName": cover.name if cover else None,
            "warnings": list(match["warnings"]),
        }
        if entry["mode"] == "custom" and entry["hero"]:
            entry["customId"] = index.make_custom_id(entry["hero"], entry["name"], taken)
        entries.append(entry)

    for current, dirs, filenames in os.walk(root):
        dirs[:] = sorted(
            d for d in dirs if not d.startswith(".") and d.lower() not in SKIP_DIRS
        )
        dir_path = Path(current)
        files = sorted(
            [dir_path / name for name in filenames if not name.startswith(".") and (dir_path / name).is_file()],
            key=lambda p: p.name.lower(),
        )
        if not files:
            continue
        zips = [f for f in files if f.suffix.lower() == ".zip"]
        v3105s = [f for f in files if f.suffix.lower() == ".3105"]
        is_root = dir_path == root

        # A folder-per-skin layout may have arbitrary file names inside it.
        if not is_root and len(zips) == 1 and len(v3105s) == 1:
            zip_file, v_file = zips[0], v3105s[0]
            zip_key = norm_key(_strip_kind_suffix(zip_file.stem, "zip"))
            v_key = norm_key(_strip_kind_suffix(v_file.stem, "3105"))
            dir_key = norm_key(dir_path.name)
            candidates = []

            def add_candidate(value: str) -> None:
                if value and value not in candidates:
                    candidates.append(value)

            dir_match = index.match_key(dir_key) if dir_key else None
            hero_only_dir = bool(dir_match and dir_match.get("hero") and dir_match.get("matchScore") == 1)
            generic = {"pack", "skin", "mod", "file", "files", "archive", "download", "zip", "3105"}
            if hero_only_dir:
                add_candidate(dir_key)
                for file_key in (zip_key, v_key):
                    if not file_key or file_key == dir_key:
                        continue
                    if index.has_hero_prefix(file_key):
                        add_candidate(file_key)
                    elif file_key not in generic:
                        add_candidate(f"{dir_key}-{file_key}")
            else:
                for candidate in (dir_key, zip_key, v_key):
                    add_candidate(candidate)

            def rank(candidate: str):
                match = index.match_key(candidate)
                return (
                    match["matchScore"],
                    0 if match["warnings"] else 1,
                    len(candidate),
                    candidate,
                )

            key = max(candidates, key=rank) if candidates else dir_key
            add_entry(key, dir_path, zip_file, v_file, files, allow_generic_cover=True)
            continue

        groups: dict[str, dict[str, Path]] = {}
        for zip_file in zips:
            key = norm_key(_strip_kind_suffix(zip_file.stem, "zip"))
            groups.setdefault(key, {})["zip"] = zip_file
        for v_file in v3105s:
            key = norm_key(_strip_kind_suffix(v_file.stem, "3105"))
            groups.setdefault(key, {})["3105"] = v_file
        if not groups:
            continue
        for key in sorted(groups):
            pair = groups[key]
            if "zip" in pair and "3105" in pair:
                add_entry(
                    key,
                    dir_path,
                    pair["zip"],
                    pair["3105"],
                    files,
                    allow_generic_cover=len(groups) == 1,
                )
                continue
            warnings_count += 1
            missing = "3105" if "zip" in pair else "ZIP"
            present = pair.get("zip") or pair.get("3105")
            warnings.append(f"{present.name}: missing {missing} file - skipped")

    return entries, warnings


def _scan_manifest(root: Path, index: CatalogIndex):
    manifest_path = root / "batch.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise ServiceError(f"Could not read batch.json: {exc}") from None
    items = manifest.get("skins") if isinstance(manifest, dict) else manifest
    if not isinstance(items, list):
        raise ServiceError("batch.json must contain a skins array")
    entries = []
    warnings = []
    taken = set()
    for position, item in enumerate(items, start=1):
        if not isinstance(item, dict):
            warnings.append(f"batch.json entry {position}: invalid object - skipped")
            continue
        if len(entries) >= MAX_SCAN_ENTRIES:
            raise ServiceError(f"batch.json has more than {MAX_SCAN_ENTRIES} skins. Split it into smaller batches.")
        raw_zip = str(item.get("zip") or "").strip()
        auto_zip = bool(item.get("autoZip")) or not raw_zip
        try:
            v_file = _safe_rel_file(root, str(item.get("3105") or item.get("v3105") or ""))
            if v_file.suffix.lower() != ".3105":
                raise ServiceError(f"{v_file.name} is not a .3105 file")
            if auto_zip:
                zip_file = None
            else:
                zip_file = _safe_rel_file(root, raw_zip)
                if zip_file.suffix.lower() != ".zip":
                    raise ServiceError(f"{zip_file.name} is not a .zip file")
        except ServiceError as exc:
            warnings.append(f"batch.json entry {position}: {exc} - skipped")
            continue
        cover = None
        if item.get("cover"):
            try:
                candidate = _safe_rel_file(root, str(item["cover"]))
                if candidate.suffix.lower() in IMAGE_EXTS:
                    cover = candidate
            except ServiceError:
                warnings.append(f"batch.json entry {position}: cover not found - ignored")
        requested_id = str(item.get("id") or item.get("targetId") or "").strip()
        hero_value = str(item.get("hero") or "").strip()
        name_value = str(item.get("name") or "").strip()
        slug_value = str(item.get("slug") or "").strip()
        match = None
        if requested_id and requested_id in index.skin_by_id:
            match = index._from_existing(index.skin_by_id[requested_id])
        hero = index.find_hero(hero_value) if hero_value else None
        if match is None:
            if hero and name_value:
                combined = norm_key(f"{hero.get('name') or hero['id']} {name_value}")
                existing = index.existing_by_key.get(combined)
                match = index._from_existing(existing) if existing else None
                if match is None:
                    match = {
                        "mode": "custom",
                        "targetId": None,
                        "hero": hero["id"],
                        "heroName": hero.get("name") or hero["id"],
                        "name": name_value[:80],
                        "rarity": str(item.get("rarity") or "Skin")[:40],
                        "tier": None,
                        "release": _clean_release(item.get("release")),
                        "img": None,
                        "pal": hero.get("pal"),
                        "warnings": [],
                    }
            else:
                fallback_stem = zip_file.stem if zip_file else v_file.stem
                key = slug_value or (f"{hero.get('name') or hero['id']}-{name_value}" if hero and name_value else "") or name_value or fallback_stem
                match = index.match_key(key)
                if match["mode"] != "existing":
                    if hero:
                        match["hero"] = hero["id"]
                        match["heroName"] = hero.get("name") or hero["id"]
                        match["pal"] = match.get("pal") or hero.get("pal")
                        match["warnings"] = [w for w in match["warnings"] if "hero" not in w.lower()]
                    elif hero_value:
                        match["warnings"].append(f"Unknown hero: {hero_value}")
                    if name_value:
                        match["name"] = name_value[:80]
                        match["warnings"] = [w for w in match["warnings"] if "name" not in w.lower()]
        if match["mode"] == "custom":
            if not match.get("hero") and not any("hero" in w.lower() for w in match.get("warnings") or []):
                match.setdefault("warnings", []).append("Choose a hero")
            match["rarity"] = str(item.get("rarity") or match.get("rarity") or "Skin")[:40]
            match["release"] = _clean_release(item.get("release")) or match.get("release")
        fallback_stem = zip_file.stem if zip_file else v_file.stem
        key = slug_value or (match.get("name") or fallback_stem)
        entry = {
            "key": slugify(key),
            "mode": match["mode"],
            "targetId": match["targetId"],
            "customId": None,
            "hero": match["hero"],
            "heroName": match["heroName"],
            "name": match["name"],
            "rarity": match["rarity"],
            "tier": match["tier"],
            "release": match["release"],
            "img": match["img"],
            "pal": match["pal"],
            "zip": zip_file.relative_to(root).as_posix() if zip_file else None,
            "autoZip": bool(auto_zip),
            "3105": v_file.relative_to(root).as_posix(),
            "zipName": zip_file.name if zip_file else None,
            "v3105Name": v_file.name,
            "cover": cover.relative_to(root).as_posix() if cover else None,
            "coverName": cover.name if cover else None,
            "warnings": list(match.get("warnings") or []),
        }
        if entry["mode"] == "custom" and entry["hero"]:
            entry["customId"] = index.make_custom_id(entry["hero"], entry["name"], taken)
        entries.append(entry)
    return entries, warnings


def _clean_release(value) -> str | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    if re.fullmatch(r"\d{4}-\d{2}(-\d{2})?", raw):
        return raw
    return None


def _dedupe_entry_keys(entries: list[dict]) -> None:
    seen: dict[str, int] = {}
    for entry in entries:
        key = entry.get("key") or "skin"
        if key in seen:
            seen[key] += 1
            entry["key"] = f"{key}-{seen[key]}"
        else:
            seen[key] = 1


def scan_folder(folder: str) -> dict:
    if not folder or not str(folder).strip():
        raise ServiceError("Choose an input folder first")
    try:
        root = Path(str(folder).strip().strip('"')).expanduser().resolve()
    except Exception:
        raise ServiceError("That folder path is not valid") from None
    if not root.is_dir():
        raise ServiceError("Folder not found. Check the path and try again.")
    catalog = _load_catalog()
    index = CatalogIndex(catalog)
    uses_manifest = (root / "batch.json").is_file()
    if uses_manifest:
        entries, warnings = _scan_manifest(root, index)
    else:
        entries, warnings = _scan_auto(root, index)
    _dedupe_entry_keys(entries)
    # Rebuild custom ids after dedupe so collisions are impossible.
    taken = set()
    for entry in entries:
        if entry.get("mode") == "custom" and entry.get("hero"):
            entry["customId"] = index.make_custom_id(entry["hero"], entry["name"], taken)
        else:
            entry["customId"] = None
    ready = sum(
        1
        for e in entries
        if e.get("hero")
        and e.get("name")
        and (e.get("zip") or e.get("autoZip"))
        and e.get("3105")
    )
    if not entries and not warnings:
        warnings.append(
            "No ZIP + 3105 pairs found. Use matching names like skin-name.zip and skin-name.3105, or add batch.json."
        )
    return {
        "folder": str(root),
        "usesManifest": uses_manifest,
        "entries": entries,
        "warnings": warnings,
        "ready": ready,
        "heroes": [
            {"id": h["id"], "name": h.get("name") or h["id"]}
            for h in sorted(index.heroes, key=lambda h: (h.get("name") or h["id"]).lower())
        ],
    }


# ---------------------------------------------------------------------------
# Batch jobs
# ---------------------------------------------------------------------------

def _random_id(length: int = 8) -> str:
    alphabet = string.ascii_lowercase + string.digits
    return "".join(random.choice(alphabet) for _ in range(length))


def _alias_for(slug: str, kind: str) -> str:
    base = re.sub(r"[^a-z0-9-]+", "-", _ascii(slug).lower()).strip("-")[:20].strip("-")
    suffix = "zip" if kind == "zip" else "3105"
    if base:
        return f"js-{base}-{suffix}"
    return f"js-{suffix}-{_random_id(5)}"


class BatchManager:
    def __init__(self, credentials: CredentialStore):
        self.credentials = credentials
        self.lock = threading.RLock()
        self.active_job_id: str | None = None
        JOBS_DIR.mkdir(parents=True, exist_ok=True)
        self._recover()

    def _recover(self) -> None:
        for path in JOBS_DIR.glob("*.json"):
            job = _read_json(path)
            if isinstance(job, dict) and job.get("status") in ("queued", "running"):
                job["status"] = "interrupted"
                job["error"] = "The local launcher restarted. Click Retry failed to continue."
                job["updatedAt"] = now_iso()
                _write_json(path, job)

    def _job_path(self, job_id: str) -> Path:
        if not re.fullmatch(r"[a-z0-9-]{6,64}", job_id or ""):
            raise ServiceError("Invalid job id")
        return JOBS_DIR / f"{job_id}.json"

    def load_job(self, job_id: str) -> dict:
        job = _read_json(self._job_path(job_id))
        if not isinstance(job, dict):
            raise ServiceError("Batch job not found")
        return job

    def save_job(self, job: dict) -> None:
        job["updatedAt"] = now_iso()
        _write_json(self._job_path(job["id"]), job)

    def latest_job_id(self) -> str | None:
        try:
            files = sorted(JOBS_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        except Exception:
            return None
        return files[0].stem if files else None

    def status(self) -> dict:
        active = None
        with self.lock:
            active = self.active_job_id
        return {
            "credentials": self.credentials.status(),
            "latestJobId": active or self.latest_job_id(),
            "activeJobId": active,
            "defaultFolder": str(ROOT / "batch-upload"),
            "hasDefaultFolder": (ROOT / "batch-upload").is_dir(),
        }

    def create_job(self, folder: str, raw_entries: list) -> dict:
        if not folder or not str(folder).strip():
            raise ServiceError("Choose an input folder first")
        root = Path(str(folder).strip().strip('"')).expanduser().resolve()
        if not root.is_dir():
            raise ServiceError("Folder not found")
        if not isinstance(raw_entries, list) or not raw_entries:
            raise ServiceError("No skins to upload")
        if len(raw_entries) > MAX_SCAN_ENTRIES:
            raise ServiceError(f"Too many skins in one batch (max {MAX_SCAN_ENTRIES})")
        if self.credentials.status()["safelinku"] is False or self.credentials.status()["mediafire"] is False:
            raise ServiceError("Save SafelinkU and MediaFire API credentials first")

        catalog = _load_catalog()
        index = CatalogIndex(catalog)
        taken = set()
        entries = []
        seen_keys: set[str] = set()

        for position, raw in enumerate(raw_entries, start=1):
            if not isinstance(raw, dict):
                raise ServiceError(f"Entry {position} is invalid")
            raw_zip = str(raw.get("zip") or "").strip()
            auto_zip = bool(raw.get("autoZip")) or not raw_zip
            v_file = _safe_rel_file(root, str(raw.get("3105") or raw.get("v3105") or ""))
            if v_file.suffix.lower() != ".3105":
                raise ServiceError(f"{v_file.name} is not a .3105 file")
            if auto_zip:
                zip_file = None
            else:
                zip_file = _safe_rel_file(root, raw_zip)
                if zip_file.suffix.lower() != ".zip":
                    raise ServiceError(f"{zip_file.name} is not a .zip file")
            cover_file = None
            if raw.get("cover"):
                try:
                    candidate = _safe_rel_file(root, str(raw["cover"]))
                    if candidate.suffix.lower() in IMAGE_EXTS:
                        cover_file = candidate
                except ServiceError:
                    cover_file = None

            mode = str(raw.get("mode") or "custom")
            requested_target = str(raw.get("targetId") or "").strip()
            if mode == "existing" or (requested_target and requested_target in index.skin_by_id):
                skin = index.skin_by_id.get(requested_target)
                if not skin:
                    raise ServiceError(f"Entry {position}: catalog skin not found")
                hero = index.hero_by_id.get(skin.get("hero")) or index.find_hero(skin.get("heroName") or "")
                entry = {
                    "mode": "existing",
                    "targetId": skin["id"],
                    "customId": None,
                    "hero": skin.get("hero"),
                    "heroName": skin.get("heroName") or (hero or {}).get("name") or "",
                    "name": skin.get("name") or "Untitled skin",
                    "rarity": skin.get("rarity") or "Skin",
                    "tier": skin.get("tier") or None,
                    "release": skin.get("release") or None,
                    "img": skin.get("img") or None,
                    "pal": skin.get("pal") or (hero or {}).get("pal"),
                }
            else:
                hero = index.find_hero(str(raw.get("hero") or ""))
                if not hero:
                    raise ServiceError(f"Entry {position}: choose a hero")
                name = str(raw.get("name") or "").strip()[:80]
                if not name:
                    raise ServiceError(f"Entry {position}: skin name is required")
                rarity = str(raw.get("rarity") or "Skin").strip()[:40] or "Skin"
                release = _clean_release(raw.get("release"))
                custom_id = str(raw.get("customId") or "").strip()
                if (
                    not re.fullmatch(r"custom-[a-z0-9-]{2,64}", custom_id)
                    or custom_id in index.skin_by_id
                    or custom_id in taken
                ):
                    custom_id = index.make_custom_id(hero["id"], name, taken)
                else:
                    taken.add(custom_id)
                entry = {
                    "mode": "custom",
                    "targetId": None,
                    "customId": custom_id,
                    "hero": hero["id"],
                    "heroName": hero.get("name") or hero["id"],
                    "name": name,
                    "rarity": rarity,
                    "tier": None if rarity == "Skin" else re.sub(r"[^a-z0-9]+", "", rarity.lower()) or None,
                    "release": release,
                    "img": None,
                    "pal": hero.get("pal") or None,
                }

            key_base = slugify(str(raw.get("key") or raw.get("slug") or entry["name"] or "skin"), 48)
            key = key_base
            n = 2
            while key in seen_keys:
                key = f"{key_base}-{n}"
                n += 1
            seen_keys.add(key)

            entry.update(
                {
                    "key": key,
                    "slug": slugify(f"{entry.get('heroName') or ''} {entry['name'] or key}", 48),
                    "zip": zip_file.relative_to(root).as_posix() if zip_file else None,
                    "autoZip": bool(auto_zip),
                    "3105": v_file.relative_to(root).as_posix(),
                    "cover": cover_file.relative_to(root).as_posix() if cover_file else None,
                    "status": "pending",
                    "stage": "",
                    "error": None,
                    "mediafire": {},
                    "links": {},
                }
            )
            entries.append(entry)

        job_id = f"{datetime.now().strftime('%Y%m%d-%H%M%S')}-{_random_id(6)}"
        job = {
            "id": job_id,
            "createdAt": now_iso(),
            "updatedAt": now_iso(),
            "folder": str(root),
            "status": "queued",
            "error": None,
            "entries": entries,
        }
        with self.lock:
            if self.active_job_id:
                raise ServiceError("Another batch job is still running. Wait for it to finish first.")
            self.save_job(job)
            self.active_job_id = job_id
        thread = threading.Thread(target=self._run_job, args=(job_id,), daemon=True)
        thread.start()
        return self.load_job(job_id)

    def _update_entry(self, job_id: str, index: int, patch: dict) -> dict:
        with self.lock:
            job = self.load_job(job_id)
            entry = job["entries"][index]
            entry.update(patch)
            self.save_job(job)
            return job

    def _set_job(self, job_id: str, patch: dict) -> dict:
        with self.lock:
            job = self.load_job(job_id)
            job.update(patch)
            self.save_job(job)
            return job

    def _run_job(self, job_id: str) -> None:
        try:
            job = self.load_job(job_id)
            creds = self.credentials.load()
            if not all(creds.get(k) for k in CRED_FIELDS):
                self._set_job(job_id, {"status": "failed", "error": "Save SafelinkU and MediaFire API credentials first."})
                for i, entry in enumerate(job["entries"]):
                    if entry.get("status") == "pending":
                        self._update_entry(job_id, i, {"status": "failed", "error": "Credentials missing"})
                return
            self._set_job(job_id, {"status": "running", "error": None})
            try:
                mf = MediaFireClient(
                    creds["mediafireEmail"],
                    creds["mediafirePassword"],
                    creds["mediafireAppId"],
                    creds["mediafireApiKey"],
                )
                mf.login()
            except FatalServiceError as exc:
                self._set_job(job_id, {"status": "failed", "error": str(exc)})
                return
            except ServiceError as exc:
                self._set_job(job_id, {"status": "failed", "error": str(exc)})
                return

            sl = SafelinkuClient(creds["safelinkuToken"])
            root = Path(job["folder"])
            fatal_error = None
            job = self.load_job(job_id)

            for index, entry in enumerate(job["entries"]):
                if entry.get("status") == "done":
                    continue
                self._update_entry(job_id, index, {"status": "running", "stage": "Starting", "error": None})
                try:
                    links = entry.setdefault("links", {})
                    media = entry.setdefault("mediafire", {})
                    upload_stem = entry.get("slug") or entry["key"]
                    for kind in ("zip", "3105"):
                        label = "ZIP" if kind == "zip" else "3105"
                        existing = media.get(kind) if isinstance(media.get(kind), dict) else {}
                        url = str(existing.get("url") or "")
                        if not url:
                            self._update_entry(job_id, index, {"stage": f"Uploading {label} to MediaFire"})
                            temp_zip = None
                            try:
                                if kind == "zip" and entry.get("autoZip"):
                                    source = _safe_rel_file(root, entry.get("3105"))
                                    staging = LOCAL_DIR / "staging"
                                    staging.mkdir(parents=True, exist_ok=True)
                                    temp_zip = staging / f"{job_id}-{index:03d}-{upload_stem}.zip"
                                    _write_stored_zip(source, f"{upload_stem}.3105", temp_zip)
                                    file_path = temp_zip
                                else:
                                    rel = entry.get(kind)
                                    file_path = _safe_rel_file(root, rel)
                                upload_name = f"{upload_stem}.{kind}"
                                uploaded = mf.upload_file(file_path, upload_name)
                            finally:
                                if temp_zip is not None:
                                    try:
                                        temp_zip.unlink(missing_ok=True)
                                    except OSError:
                                        pass
                            media[kind] = uploaded
                            url = uploaded["url"]
                            self._update_entry(job_id, index, {"mediafire": media})
                        gate_entry = links.get(kind) if isinstance(links.get(kind), dict) else {}
                        gate = str(gate_entry.get("gate") or "")
                        if not gate:
                            self._update_entry(job_id, index, {"stage": f"Creating SafelinkU link for {label}"})
                            gate = sl.create_link(url, _alias_for(entry.get("slug") or entry["key"], kind))
                            links[kind] = {"url": url, "gate": gate}
                            self._update_entry(job_id, index, {"links": links})
                    self._update_entry(job_id, index, {"status": "done", "stage": "Done", "error": None})
                except FatalServiceError as exc:
                    fatal_error = str(exc)
                    self._update_entry(job_id, index, {"status": "failed", "stage": "", "error": str(exc)})
                    break
                except ServiceError as exc:
                    self._update_entry(job_id, index, {"status": "failed", "stage": "", "error": str(exc)})
                except Exception as exc:  # noqa: BLE001
                    log_error(f"job {job_id} entry {index}", exc)
                    self._update_entry(
                        job_id,
                        index,
                        {"status": "failed", "stage": "", "error": f"Unexpected error: {exc}"},
                    )

            with self.lock:
                job = self.load_job(job_id)
                done = sum(1 for e in job["entries"] if e.get("status") == "done")
                failed = sum(1 for e in job["entries"] if e.get("status") == "failed")
                pending = sum(1 for e in job["entries"] if e.get("status") == "pending")
                if fatal_error:
                    status = "failed"
                    error = fatal_error
                else:
                    status = "done"
                    error = None
                job["status"] = status
                job["error"] = error
                job["summary"] = {"done": done, "failed": failed, "pending": pending, "total": len(job["entries"])}
                self.save_job(job)
        except Exception as exc:  # noqa: BLE001
            log_error(f"job {job_id}", exc)
            try:
                self._set_job(job_id, {"status": "failed", "error": f"Unexpected error: {exc}"})
            except Exception:
                pass
        finally:
            with self.lock:
                if self.active_job_id == job_id:
                    self.active_job_id = None

    def retry_job(self, job_id: str) -> dict:
        with self.lock:
            if self.active_job_id:
                raise ServiceError("Another batch job is still running. Wait for it to finish first.")
            job = self.load_job(job_id)
            creds_status = self.credentials.status()
            if not creds_status["safelinku"] or not creds_status["mediafire"]:
                raise ServiceError("Save SafelinkU and MediaFire API credentials first")
            incomplete = False
            for entry in job["entries"]:
                if entry.get("status") != "done":
                    incomplete = True
                    entry["status"] = "pending"
                    entry["stage"] = ""
                    entry["error"] = None
            if not incomplete:
                raise ServiceError("Nothing to retry - all finished entries are already complete")
            job["status"] = "queued"
            job["error"] = None
            self.save_job(job)
            self.active_job_id = job_id
        thread = threading.Thread(target=self._run_job, args=(job_id,), daemon=True)
        thread.start()
        return self.load_job(job_id)

    def cover_info(self, job_id: str, index: int) -> tuple[Path, str]:
        job = self.load_job(job_id)
        try:
            entry = job["entries"][index]
        except (IndexError, TypeError):
            raise ServiceError("Cover not found") from None
        rel = entry.get("cover")
        if not rel:
            raise ServiceError("No cover for this skin")
        root = Path(job["folder"]).resolve()
        path = _safe_rel_file(root, rel)
        if path.suffix.lower() not in IMAGE_EXTS:
            raise ServiceError("Invalid cover image")
        return path, path.name


# ---------------------------------------------------------------------------
# Runtime token helper shared with the launcher
# ---------------------------------------------------------------------------

def build_alias(slug: str, kind: str) -> str:
    return _alias_for(slug, kind)
