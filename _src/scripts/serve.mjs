#!/usr/bin/env node
/**
 * Serve the browser application and the separate, account-only API on one origin.
 */
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createApi } from "../server/api.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(here, "..", "out");
const policy = JSON.parse(readFileSync(resolve(here, "..", "security-headers.json"), "utf8"));

const port = Number(process.env.PORT ?? "3000");
const host = process.env.HOST ?? "0.0.0.0";
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT configuration");

const api = createApi();
const clerkOrigin = api.publicConfig.clerkFrontendOrigin;

const SECURITY_HEADERS = {
  ...policy.headers,
  "Content-Security-Policy": [...policy.contentSecurityPolicy, ...policy.headerOnlyDirectives].join("; "),
};
if (process.env.NODE_ENV === "production" && process.env.APP_URL?.startsWith("https://")) {
  SECURITY_HEADERS["Strict-Transport-Security"] = "max-age=31536000";
}

const documents = new Map();
function documentFor(file) {
  if (documents.has(file)) return documents.get(file);
  const html = readFileSync(file, "utf8");
  const hashes = [...new Set([...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attributes, body]) => body && !/\bsrc\s*=/.test(attributes))
    .map(([, , body]) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`))];
  const directives = policy.contentSecurityPolicy.map((directive) => {
    const name = directive.split(" ")[0];
    if (name === "script-src") return [directive.replace(" 'unsafe-inline'", ""), ...hashes].join(" ");
    if (clerkOrigin) {
      if (name === "connect-src") return `${directive} ${clerkOrigin}`;
      // The bundled Clerk SDK uses a blob URL for its session timer worker.
      if (name === "worker-src") return "worker-src blob:";
    }
    return directive;
  });
  const meta = directives.join("; ");
  const document = {
    body: Buffer.from(html.replace(/<meta http-equiv="Content-Security-Policy" content="[^"]*"\s*\/?>/i,
      `<meta http-equiv="Content-Security-Policy" content="${meta}">`)),
    header: [...directives, ...policy.headerOnlyDirectives].join("; "),
  };
  documents.set(file, document);
  return document;
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".map": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

if (!existsSync(join(root, "index.html"))) {
  console.error("out/index.html was not found. Run `npm run build` first.");
  process.exit(1);
}

function cacheControl(urlPath, extension) {
  if (urlPath.startsWith("/_next/static/")) return "public, max-age=31536000, immutable";
  if (extension === ".html" || extension === ".txt") return "no-cache";
  return "public, max-age=3600";
}

/** Maps a request path to a file inside `out/`, or null. Never resolves outside the root. */
function locate(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const target = normalize(join(root, decoded));
  if (target !== root && !target.startsWith(root + sep)) return null;

  const stat = statSync(target, { throwIfNoEntry: false });
  if (stat?.isFile()) return { file: target };
  if (stat?.isDirectory()) {
    const index = join(target, "index.html");
    if (!existsSync(index)) return null;
    return decoded.endsWith("/") ? { file: index } : { redirect: `${urlPath}/` };
  }
  return null;
}

function send(response, status, headers, body) {
  response.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  response.end(body);
}

const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 16_384 }, (request, response) => {
  const urlPath = (request.url ?? "/").split("?")[0] || "/";
  if (urlPath === "/api" || urlPath.startsWith("/api/")) {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    Promise.resolve().then(() => api.handle(request, response)).catch(() => {
      if (response.headersSent) response.destroy();
      else send(response, 500, { "Content-Type": "application/json", "Cache-Control": "no-store" }, '{"error":"Service unavailable"}');
    });
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    request.resume();
    send(response, 405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }, "Method not allowed\n");
    return;
  }

  const found = locate(urlPath);

  if (found?.redirect) {
    send(response, 308, { Location: found.redirect, "Cache-Control": "no-cache" });
    return;
  }

  const file = found?.file ?? join(root, "404.html");
  const status = found?.file ? 200 : 404;
  const extension = extname(file);
  const size = statSync(file, { throwIfNoEntry: false })?.size;
  if (size === undefined) {
    send(response, 404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }, "Not found\n");
    return;
  }

  const document = extension === ".html" ? documentFor(file) : null;
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    ...(document ? { "Content-Security-Policy": document.header } : {}),
    "Content-Type": TYPES[extension] ?? "application/octet-stream",
    "Content-Length": document?.body.length ?? size,
    "Cache-Control": status === 200 ? cacheControl(urlPath, extension) : "no-store",
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  if (document) {
    response.end(document.body);
    return;
  }
  createReadStream(file)
    .on("error", () => response.destroy())
    .pipe(response);
});

server.listen(port, host, () => {
  console.log(`Autheo Close Desk: serving ${root} on ${host}:${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(() => {
    Promise.resolve().then(() => api.close()).then(() => process.exit(0), () => process.exit(1));
  }));
}
