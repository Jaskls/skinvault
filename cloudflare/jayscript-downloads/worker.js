/**
 * JayScript private download gateway.
 *
 * This Worker is isolated from the Jaycole injector runtime. It reads existing
 * packages from the private `jaycole-skins` R2 bucket; it has no write paths.
 *
 * URL shape:
 *   GET|HEAD /f/<skin-id>/<hmac-signature>.zip
 *   GET|HEAD /f/<skin-id>/<hmac-signature>.3105
 *
 * Signatures are HMAC-SHA256 over `v1|<skin-id>|<kind>` using the Worker secret
 * DOWNLOAD_SIGNING_KEY. Requests without a valid signature get a plain 404.
 * There is no catalogue, listing, CORS, or public R2 URL.
 *
 * ZIPs are streamed on the fly: a stored ZIP header + the `.3105` object +
 * the central directory. CRC32 and sizes come from manifest.json so the Worker
 * does not have to burn CPU hashing hundreds of megabytes per download.
 */

import MANIFEST from "./manifest.json";

const ITEMS = (MANIFEST && MANIFEST.items && typeof MANIFEST.items === "object")
  ? MANIFEST.items
  : {};
const PATH_RE = /^\/f\/([a-z0-9][a-z0-9-]{0,79})\/([A-Za-z0-9_-]{43})\.(zip|3105)$/;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const DOS_TIME = 0;

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch {
      // Never leak stack traces or binding details.
      return notFound();
    }
  },
};

async function handle(request, env) {
  const url = new URL(request.url);

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { ...baseHeaders(), Allow: "GET, HEAD" },
    });
  }

  const match = PATH_RE.exec(url.pathname);
  if (!match) return notFound();

  const [, skinId, providedSig, kind] = match;
  const item = ITEMS[skinId];
  if (!item) return notFound();

  const limited = await rateLimit(request, env);
  if (limited) return limited;

  const secret = String(env.DOWNLOAD_SIGNING_KEY || "");
  if (!secret) return notFound();
  const authorized = await verifySignature(
    secret,
    `v1|${skinId}|${kind}`,
    providedSig,
  );
  if (!authorized) return notFound();

  if (request.method === "HEAD") {
    return serveHead(request, env, item, kind);
  }
  return serveGet(request, env, item, kind);
}

/* ------------------------------------------------------------- object read */

async function locate(env, key) {
  const primary = await env.SKINS.head(key);
  if (primary) return { binding: env.SKINS, head: primary };
  if (env.EXTRA) {
    const extra = await env.EXTRA.head(key);
    if (extra) return { binding: env.EXTRA, head: extra };
  }
  return null;
}

async function serveHead(request, env, item, kind) {
  const located = await locate(env, item.key);
  if (!located) return notFound();
  if (located.head.size !== item.size) return unavailable();

  if (kind === "zip") {
    const zip = zipLayout(item.v3105Name, item.size, item.crc32);
    if (!zip) return unavailable();
    return new Response(null, {
      status: 200,
      headers: responseHeaders(item.zipName, "application/zip", zip.total),
    });
  }
  return new Response(null, {
    status: 200,
    headers: {
      ...responseHeaders(item.v3105Name, "application/octet-stream", item.size),
      "Accept-Ranges": "bytes",
    },
  });
}

async function serveGet(request, env, item, kind) {
  if (kind === "zip") return serveZip(request, env, item);
  return servePackage(request, env, item);
}

async function servePackage(request, env, item) {
  const located = await locate(env, item.key);
  if (!located) return notFound();
  if (located.head.size !== item.size) return unavailable();

  const size = item.size;
  const range = parseRange(request.headers.get("range"), size);
  if (range === "invalid") {
    return new Response(null, {
      status: 416,
      headers: {
        ...baseHeaders(),
        "Content-Range": `bytes */${size}`,
        "Accept-Ranges": "bytes",
      },
    });
  }

  const partial = range !== "full";
  const start = partial ? range.start : 0;
  const end = partial ? range.end : size - 1;
  const length = end - start + 1;
  const headers = {
    ...responseHeaders(item.v3105Name, "application/octet-stream", length),
    "Accept-Ranges": "bytes",
  };
  if (partial) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;

  const object = partial
    ? await located.binding.get(item.key, {
        range: { offset: start, length },
      })
    : await located.binding.get(item.key);
  if (!object) return notFound();
  // R2ObjectBody.size is the full object size even for ranged reads.
  if (object.size !== size) return unavailable();

  return new Response(object.body, {
    status: partial ? 206 : 200,
    headers,
  });
}

async function serveZip(request, env, item) {
  const located = await locate(env, item.key);
  if (!located) return notFound();
  if (located.head.size !== item.size) return unavailable();

  const layout = zipLayout(item.v3105Name, item.size, item.crc32);
  if (!layout) return unavailable();

  const object = await located.binding.get(item.key);
  if (!object) return notFound();
  if (object.size !== item.size) return unavailable();

  const headers = responseHeaders(item.zipName, "application/zip", layout.total);
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  const stream = zipStream(layout, object.body);
  return new Response(stream, { status: 200, headers });
}

/* -------------------------------------------------------------- ZIP stream */

function zipLayout(name, size, crc32) {
  if (
    typeof name !== "string" ||
    !name ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > 0xfffffffe ||
    !Number.isFinite(crc32)
  ) {
    return null;
  }
  const nameBytes = new TextEncoder().encode(name);
  if (!nameBytes.length || nameBytes.length > 0xffff) return null;

  const crc = crc32 >>> 0;
  const localSize = 30 + nameBytes.length;
  const centralSize = 46 + nameBytes.length;
  const centralOffset = localSize + size;
  const eocdSize = 22;
  const total = centralOffset + centralSize + eocdSize;
  if (!Number.isSafeInteger(total)) return null;

  const header = new Uint8Array(localSize);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, 0x04034b50, true); // local file header signature
  hv.setUint16(4, 20, true); // version needed
  hv.setUint16(6, 0x0800, true); // UTF-8 filename
  hv.setUint16(8, 0, true); // stored (no compression)
  hv.setUint16(10, DOS_TIME, true);
  hv.setUint16(12, DOS_DATE, true);
  hv.setUint32(14, crc, true);
  hv.setUint32(18, size, true); // compressed size
  hv.setUint32(22, size, true); // uncompressed size
  hv.setUint16(26, nameBytes.length, true);
  hv.setUint16(28, 0, true);
  header.set(nameBytes, 30);

  const trailer = new Uint8Array(centralSize + eocdSize);
  const cv = new DataView(trailer.buffer);
  // Central directory header.
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 20, true); // version made by
  cv.setUint16(6, 20, true); // version needed
  cv.setUint16(8, 0x0800, true);
  cv.setUint16(10, 0, true);
  cv.setUint16(12, DOS_TIME, true);
  cv.setUint16(14, DOS_DATE, true);
  cv.setUint32(16, crc, true);
  cv.setUint32(20, size, true);
  cv.setUint32(24, size, true);
  cv.setUint16(28, nameBytes.length, true);
  cv.setUint16(30, 0, true); // extra length
  cv.setUint16(32, 0, true); // comment length
  cv.setUint16(34, 0, true); // disk number start
  cv.setUint16(36, 0, true); // internal attrs
  cv.setUint32(38, 0, true); // external attrs
  cv.setUint32(42, 0, true); // local header offset
  trailer.set(nameBytes, 46);

  // End of central directory record.
  const e = centralSize;
  cv.setUint32(e, 0x06054b50, true);
  cv.setUint16(e + 4, 0, true);
  cv.setUint16(e + 6, 0, true);
  cv.setUint16(e + 8, 1, true);
  cv.setUint16(e + 10, 1, true);
  cv.setUint32(e + 12, centralSize, true);
  cv.setUint32(e + 16, centralOffset, true);
  cv.setUint16(e + 20, 0, true);

  return { header, trailer, total };
}

function zipStream(layout, body) {
  // FixedLengthStream keeps Content-Length intact and aborts if the R2 object
  // ever ends up shorter or longer than the manifest says.
  const { readable, writable } = new FixedLengthStream(layout.total);
  const writer = writable.getWriter();
  const reader = body.getReader();
  (async () => {
    try {
      await writer.write(layout.header);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) await writer.write(value);
      }
      await writer.write(layout.trailer);
      await writer.close();
    } catch (error) {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      try {
        await writer.abort(error);
      } catch {
        // ignore
      }
    }
  })();
  return readable;
}

/* ---------------------------------------------------------------- security */

async function rateLimit(request, env) {
  const limiter = env.DOWNLOAD_RATE_LIMITER;
  if (!limiter || typeof limiter.limit !== "function") {
    console.error("rateLimit: binding missing");
    return null;
  }
  const ip = String(request.headers.get("CF-Connecting-IP") || "local").slice(0, 64);
  let allowed = true;
  try {
    const result = await limiter.limit({ key: `download:${ip}` });
    allowed = Boolean(result && result.success);
  } catch (error) {
    // Fail open on limiter errors so legitimate downloads are never broken.
    console.error("rateLimit: error", String(error));
    allowed = true;
  }
  if (allowed) return null;
  return new Response("Too Many Requests", {
    status: 429,
    headers: {
      ...baseHeaders(),
      "Content-Type": "text/plain; charset=utf-8",
      "Retry-After": "60",
    },
  });
}

async function verifySignature(secret, message, provided) {
  try {
    const keyBytes = b64urlToBytes(secret);
    const sigBytes = b64urlToBytes(provided);
    if (!keyBytes || !sigBytes || sigBytes.length !== 32) return false;
    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      new TextEncoder().encode(message),
    );
  } catch {
    return false;
  }
}

function b64urlToBytes(value) {
  const text = String(value || "");
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  let padded = text.replace(/-/g, "+").replace(/_/g, "/");
  while (padded.length % 4) padded += "=";
  try {
    const raw = atob(padded);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function parseRange(header, size) {
  if (!header) return "full";
  const text = String(header).trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(text);
  if (!match) return "full";
  const [, startText, endText] = match;
  if (startText === "" && endText === "") return "full";
  if (startText === "") {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }
  const start = Number(startText);
  const end = endText === "" ? size - 1 : Number(endText);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= size ||
    end < start
  ) {
    return "invalid";
  }
  return { start, end: Math.min(end, size - 1) };
}

function asciiFilename(name) {
  const clean = String(name || "download").replace(/[^A-Za-z0-9._-]+/g, "_");
  return clean || "download";
}

function baseHeaders() {
  return {
    "Cache-Control": "private, no-store, max-age=0",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Download-Options": "noopen",
    "X-Permitted-Cross-Domain-Policies": "none",
    "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  };
}

function responseHeaders(filename, contentType, length) {
  return {
    ...baseHeaders(),
    "Content-Type": contentType,
    "Content-Length": String(length),
    "Content-Disposition": `attachment; filename="${asciiFilename(filename)}"`,
  };
}

function notFound() {
  return new Response("Not found", {
    status: 404,
    headers: {
      ...baseHeaders(),
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

function unavailable() {
  return new Response("Download unavailable", {
    status: 503,
    headers: {
      ...baseHeaders(),
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}
