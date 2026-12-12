"use strict";

/*
 * Static file serving for Chronofold.
 *
 * Usage:
 *   const { createStatics } = require("./lib/statics");
 *   const statics = createStatics({ root: pathToSiteDir });
 *   const response = await statics.handle(req, res);
 *
 * handle() is meant to be called LAST by the server, after API routes:
 *   - returns null when the request is not for this module (non-GET/HEAD),
 *     leaving the caller to respond (typically 404);
 *   - otherwise resolves { status, headers, body } where body is a Buffer
 *     for regular files and a utf-8 string when serving index.html
 *     (directory index / SPA fallback).
 */

const fs = require("fs");
const path = require("path");

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml; charset=utf-8",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

// Assets safe to cache for an hour; everything else (html, data files) is no-store.
const CACHEABLE = new Set([
  ".css",
  ".js",
  ".mjs",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".ico",
  ".woff2",
]);

function json(status, error) {
  return {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ error }),
  };
}

function createStatics({ root }) {
  const rootDir = path.resolve(root);

  async function handle(req, res) { // res unused; kept for signature compatibility
    const method = String((req && req.method) || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return null;

    // Strip query string (and any fragment) before decoding.
    const raw = String((req && req.url) || "/").split("?")[0].split("#")[0] || "/";

    let decoded;
    try {
      decoded = decodeURIComponent(raw);
    } catch (err) {
      return json(400, "bad request"); // malformed percent-encoding
    }

    // Path safety: no NUL bytes and no ".." inside any decoded segment.
    if (decoded.includes("\0")) return json(400, "bad request");
    for (const segment of decoded.split("/")) {
      if (segment.includes("..")) return json(400, "bad request");
    }

    // Defense in depth: resolve and confirm the result stayed inside root.
    const resolved = path.join(rootDir, decoded);
    if (resolved !== rootDir && !resolved.startsWith(rootDir + path.sep)) {
      return json(400, "bad request");
    }

    const isDirectory = decoded.endsWith("/");
    let target;
    let ext;
    let asText; // true when serving index.html (string body per contract)

    if (isDirectory) {
      // "/" or "/sub/" -> serve that directory's index.html if it exists.
      target = path.join(resolved, "index.html");
      ext = ".html";
      asText = true;
    } else {
      ext = path.extname(resolved).toLowerCase();
      if (ext && ext !== ".") {
        // Regular file request (missing file -> 404 below).
        target = resolved;
        asText = false;
      } else {
        // Extension-less path -> SPA fallback: root index.html with 200.
        target = path.join(rootDir, "index.html");
        ext = ".html";
        asText = true;
      }
    }

    let data;
    try {
      data = await fs.promises.readFile(target);
    } catch (err) {
      const code = err && err.code;
      if (code === "EACCES" || code === "EPERM") return json(403, "forbidden");
      return json(404, "not found"); // ENOENT, EISDIR, ...
    }

    const body = asText ? data.toString("utf8") : data;
    return {
      status: 200,
      headers: {
        "Content-Type": CONTENT_TYPES[ext] || "application/octet-stream",
        "Content-Length": String(Buffer.byteLength(body)),
        "Cache-Control": CACHEABLE.has(ext) ? "public, max-age=3600" : "no-store",
      },
      body,
    };
  }

  return { handle };
}

module.exports = { createStatics };
