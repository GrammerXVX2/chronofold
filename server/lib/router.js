'use strict';

// Chronofold HTTP router.
// createRouter() -> { handle, add, use }; readBody(req, opts) collects bodies.

function decode(s) {
  try { return decodeURIComponent(s); } catch (e) { return s; }
}

// "/api/events/:id" -> { regex: /^\/api\/events\/([^/]+)$/, keys: ['id'] }
function compile(pattern) {
  const keys = [];
  let p = String(pattern);
  if (p.length > 1) p = p.replace(/\/+$/, '');
  const source = p.split('/').map((seg) => {
    if (seg.startsWith(':')) { keys.push(seg.slice(1)); return '([^/]+)'; }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/');
  return { regex: new RegExp('^' + source + '$'), keys };
}

// Normalize a handler/middleware response: object body -> JSON string with
// content-type application/json (only if caller did not set one);
// string/Buffer -> as-is; undefined -> no body.
function serialize(out) {
  const status = (out && out.status) || 200;
  const headers = Object.assign({}, out && out.headers);
  const body = out ? out.body : undefined;
  if (body === undefined) return { status, headers };
  if (typeof body === 'string' || Buffer.isBuffer(body)) return { status, headers, body };
  if (!headers['content-type']) headers['content-type'] = 'application/json';
  return { status, headers, body: JSON.stringify(body) };
}

function createRouter() {
  const routes = [];
  const middleware = [];

  function add(method, pattern, handler) {
    const { regex, keys } = compile(pattern);
    routes.push({ method: String(method).toUpperCase(), regex, keys, handler });
    return api;
  }

  // fn({req,res}) may return a response object (short-circuits) or nothing.
  function use(fn) {
    middleware.push(fn);
    return api;
  }

  // Resolves to { status, headers, body? } on a match, or null when no route
  // matched (caller decides the 404). Matches are case-sensitive; trailing
  // slashes are ignored; query params: first value wins.
  async function handle(req, res) {
    for (const fn of middleware) {
      const early = await fn({ req, res });
      if (early && typeof early === 'object') return serialize(early);
    }
    const url = new URL(req.url || '/', 'http://localhost');
    let path = url.pathname;
    if (path.length > 1) path = path.replace(/\/+$/, '');
    for (const route of routes) {
      if (route.method !== req.method) continue;
      const m = route.regex.exec(path);
      if (!m) continue;
      const params = {};
      route.keys.forEach((key, i) => { params[key] = decode(m[i + 1]); });
      const query = {};
      for (const [k, v] of url.searchParams) {
        if (!Object.prototype.hasOwnProperty.call(query, k)) query[k] = v;
      }
      const out = await route.handler({ req, res, params, query, body: req.body });
      return serialize(out);
    }
    return null;
  }

  const api = { handle, add, use };
  return api;
}

// Collect request chunks. application/json content-type -> parsed value;
// empty body -> {}; any other content-type -> { raw: string }.
// Throws { statusCode: 413 } when the body exceeds limit (default 1 MiB),
// { statusCode: 400 } on invalid application/json.
async function readBody(req, { limit = 1048576 } = {}) {
  const chunks = [];
  let size = 0;
  const push = (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw { statusCode: 413 };
    chunks.push(buf);
  };
  if (typeof req[Symbol.asyncIterator] === 'function') {
    for await (const chunk of req) push(chunk);
  } else {
    // Fallback for plain EventEmitter streams with data/end/error events.
    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (e) => { if (!settled) { settled = true; reject(e); } };
      req.on('data', (c) => { try { if (!settled) push(c); } catch (e) { fail(e); } });
      req.on('end', () => { if (!settled) { settled = true; resolve(); } });
      req.on('error', fail);
    });
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text === '') return {};
  const type = String((req.headers && req.headers['content-type']) || '').split(';')[0].trim();
  if (!/^application\/([a-z0-9.-]+\+)?json$/i.test(type)) return { raw: text };
  try { return JSON.parse(text); } catch (e) { throw { statusCode: 400 }; }
}

module.exports = { createRouter, readBody };
