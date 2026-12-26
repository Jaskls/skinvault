/**
 * JayScript private download gateway.
 *
 * This Worker is isolated from the Jaycole injector runtime. It only reads
 * from private R2 buckets (existing packages plus prebuilt asset ZIPs); it has
 * no write paths.
 *
 * URL shape:
 *   GET|HEAD /f/<skin-id>/<hmac-signature>.zip
 *   GET|HEAD /f/<skin-id>/<hmac-signature>.3105
 *
 * Signatures are HMAC-SHA256 over `v1|<skin-id>|<kind>` using the Worker secret
 * DOWNLOAD_SIGNING_KEY. Requests without a valid signature get a plain 404.
 * There is no catalogue, listing, CORS, or public R2 URL.
 *
 * `.3105` requests stream the package object from the private package buckets.
 * `.zip` requests stream a prebuilt asset ZIP (the package's files unpacked
 * under the `Art/`, `Audio/`, `UI/` asset tree) from the separate private
 * `jayscript-zips` bucket. Existing signed gate URLs keep the same shape and
 * HMAC verification for both kinds.
 */

import MANIFEST from "./manifest.json";

const ITEMS = (MANIFEST && MANIFEST.items && typeof MANIFEST.items === "object")
  ? MANIFEST.items
  : {};
const PATH_RE = /^\/f\/([a-z0-9][a-z0-9-]{0,79})\/([A-Za-z0-9_-]{43})\.(zip|3105)$/;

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
  if (kind === "zip") {
    const key = zipObjectKey(item);
    if (!key || !env.ZIPS) return unavailable();
    const zipped = await env.ZIPS.head(key);
    if (!zipped) return unavailable();
    return new Response(null, {
      status: 200,
      headers: {
        ...responseHeaders(item.zipName, "application/zip", zipped.size),
        "Accept-Ranges": "bytes",
      },
    });
  }

  const located = await locate(env, item.key);
  if (!located) return notFound();
  if (located.head.size !== item.size) return unavailable();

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

function zipObjectKey(item) {
  if (!item) return null;
  if (
    typeof item.zipKey === "string" &&
    item.zipKey &&
    !item.zipKey.startsWith("/") &&
    !item.zipKey.includes("..")
  ) {
    return item.zipKey;
  }
  if (
    typeof item.sourceRow === "string" &&
    /^[A-Za-z0-9_-]{1,120}$/.test(item.sourceRow)
  ) {
    return `v1/zip/${item.sourceRow}.zip`;
  }
  return null;
}

async function serveZip(request, env, item) {
  const key = zipObjectKey(item);
  if (!key || !env.ZIPS) return unavailable();
  const head = await env.ZIPS.head(key);
  if (!head) return unavailable();

  const size = head.size;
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
    ...responseHeaders(item.zipName, "application/zip", length),
    "Accept-Ranges": "bytes",
  };
  if (partial) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;

  const object = partial
    ? await env.ZIPS.get(key, { range: { offset: start, length } })
    : await env.ZIPS.get(key);
  if (!object) return unavailable();
  if (object.size !== size) return unavailable();

  return new Response(object.body, {
    status: partial ? 206 : 200,
    headers,
  });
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
