export class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function sendJson(res, status, value, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(value));
}

export function assertOrigin(req, appOrigin) {
  if (req.headers.origin !== appOrigin || req.headers["sec-fetch-site"] === "cross-site") {
    throw new ApiError(403, "invalid_origin");
  }
}

export function assertJson(req) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) {
    throw new ApiError(415, "unsupported_media_type");
  }
}

export function readBody(req, maxBytes) {
  const length = req.headers["content-length"];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    throw new ApiError(413, "body_too_large");
  }
  if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") {
    throw new ApiError(415, "unsupported_content_encoding");
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    const timer = setTimeout(() => fail(new ApiError(408, "request_timeout")), 10_000);
    timer.unref();
    function cleanup() {
      clearTimeout(timer);
      req.off("data", data).off("end", end).off("error", aborted).off("aborted", aborted);
    }
    function fail(error) {
      req.pause();
      cleanup();
      reject(error);
    }
    function aborted() {
      fail(new ApiError(400, "incomplete_body"));
    }
    function end() {
      cleanup();
      resolve(Buffer.concat(chunks, bytes));
    }
    function data(chunk) {
      bytes += chunk.length;
      if (bytes > maxBytes) return fail(new ApiError(413, "body_too_large"));
      chunks.push(chunk);
    }
    req.on("error", aborted).on("aborted", aborted).on("data", data).on("end", end);
  });
}

export async function assertEmptyBody(req) {
  const raw = await readBody(req, 1024);
  if (!raw.length) return;
  assertJson(req);
  let value;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new ApiError(400, "invalid_json");
  }
  if (!value || Array.isArray(value) || typeof value !== "object" || Object.keys(value).length) {
    throw new ApiError(400, "unexpected_request_fields");
  }
}

export function minuteLimiter(maxKeys = 10_000) {
  const counts = new Map();
  let window = 0;
  return (key, max) => {
    const current = Math.floor(Date.now() / 60_000);
    if (window !== current) {
      counts.clear();
      window = current;
    }
    const prior = counts.get(key);
    if ((prior === undefined && counts.size >= maxKeys) || prior >= max) {
      throw new ApiError(429, "rate_limited");
    }
    counts.set(key, (prior ?? 0) + 1);
  };
}
