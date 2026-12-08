import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const policy = JSON.parse(await readFile(join(root, "security-headers.json"), "utf8"));
const metaTag = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/;
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: "production",
  ENABLE_PROFESSIONAL: "false",
  ENABLE_BILLING: "false",
};
const nonLoopback = Object.values(networkInterfaces()).flat().find(
  (address) => address?.family === "IPv4" && !address.internal,
)?.address;

async function unusedPort() {
  const socket = createServer().listen(0, "0.0.0.0");
  await once(socket, "listening");
  const { port } = socket.address();
  await promisify(socket.close.bind(socket))();
  return port;
}

async function start(t, cwd, port, { launcher = "npm", explicitHost = false, settings = {} } = {}) {
  const started = performance.now();
  const command = {
    npm: ["npm", "start"],
    node: [process.execPath, "scripts/serve.mjs"],
    shadw: ["sh", "scripts/shadw-start.sh"],
  }[launcher];
  const child = spawn(command[0], command.slice(1), {
    cwd,
    env: { ...env, PORT: String(port), ...(explicitHost ? { HOST: "0.0.0.0" } : {}), ...settings },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  let exited = false;
  const close = once(child, "close").finally(() => { exited = true; });
  close.catch(() => {}); // Spawn failures are also surfaced by the startup wait.
  t.after(async () => {
    if (!exited && child.pid) process.kill(-child.pid, "SIGKILL"); // Also clean up npm's child.
    await close;
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk) => { logs += chunk; });
  }
  const listening = `Autheo Close Desk: serving ${cwd}/out on 0.0.0.0:${port}\n`;
  while (!logs.includes(listening)) {
    assert.ok(performance.now() - started < 10_000, `Startup timed out:\n${logs}`);
    if (exited) {
      const [code, signal] = await close;
      assert.fail(`Exited before listening (${code ?? signal}):\n${logs}`);
    }
    await delay(25);
  }
  t.diagnostic(`Listening after ${Math.round(performance.now() - started)}ms:\n${logs.trim()}`);
  return { child, close, logs };
}

async function request(t, port, path, method = "GET", host = "127.0.0.1") {
  const start = performance.now();
  const response = await fetch(`http://${host}:${port}${path}`, {
    method, redirect: "manual", signal: AbortSignal.timeout(3000),
  });
  const body = await response.text();
  t.diagnostic(`${method} ${host}:${port}${path}: ${response.status} in ${(performance.now() - start).toFixed(1)}ms`);
  return { response, body };
}

test("Node 22 production deployment contract in a minimal runtime directory", { timeout: 180_000 }, async (t) => {
  assert.equal(process.versions.node.split(".")[0], "22");
  const artifact = await mkdtemp(join(tmpdir(), "close-desk-runtime-"));
  t.after(() => rm(artifact, { recursive: true, force: true }));
  for (const path of ["package.json", "package-lock.json", "scripts/serve.mjs", "scripts/db.mjs",
    "scripts/shadw-start.sh", "server", "security-headers.json", "out"]) {
    await cp(join(root, path), join(artifact, path), { recursive: true });
  }
  for (const path of ["out/index.html", "out/reconcile/index.html", "out/_next/static"]) {
    await stat(join(artifact, path));
  }
  // Install from the lockfile inside the artifact; don't inherit the build's node_modules.
  await promisify(execFile)("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], {
    cwd: artifact, timeout: 120_000, env: { ...process.env, NODE_ENV: "production" },
  });

  const firstPort = await unusedPort();
  let secondPort = await unusedPort();
  while (secondPort === firstPort) secondPort = await unusedPort();
  for (const [port, explicitHost] of [[firstPort, true], [secondPort, false]]) {
    await t.test(`npm start on injected port ${port} (${explicitHost ? "explicit" : "default"} HOST)`, async (t) => {
      await start(t, artifact, port, { explicitHost });
      for (const path of ["/", "/reconcile/"]) {
        const { response, body } = await request(t, port, path);
        assert.equal(response.status, 200);
        assert.match(body, /<html\b/);
        assert.match(response.headers.get("content-security-policy"), /connect-src 'self'/);
        assert.match(response.headers.get("content-security-policy"), /worker-src 'none'/);
      }
      for (const path of ["/api/health", "/api/ready"]) {
        const get = await request(t, port, path);
        const head = await request(t, port, path, "HEAD");
        assert.equal(get.response.status, 200);
        assert.deepEqual(JSON.parse(get.body), { ok: true });
        assert.equal(head.response.status, 200);
        assert.equal(head.body, "");
        assert.equal(head.response.headers.get("content-type"), get.response.headers.get("content-type"));
        assert.equal(head.response.headers.get("cache-control"), "no-store");
      }
      const { response: redirect } = await request(t, port, "/reconcile");
      assert.equal(redirect.status, 308);
      assert.equal(redirect.headers.get("location"), "/reconcile/");
      assert.equal((await request(t, port, "/api/ready/")).response.status, 404);
      const { body } = await request(t, port, "/api/config");
      assert.deepEqual(JSON.parse(body), {
        professionalEnabled: false, billingEnabled: false, clerkPublishableKey: null, clerkFrontendOrigin: null,
      });
      if (nonLoopback) {
        const { response } = await request(t, port, "/api/health", "GET", nonLoopback);
        assert.equal(response.status, 200);
      } else {
        t.diagnostic("No non-loopback IPv4 address available; verified wildcard bind from the listening log.");
      }
    });
  }
  await t.test("the Node server exits cleanly on SIGTERM and closes its listening socket", async (t) => {
    const port = await unusedPort();
    const { child, close } = await start(t, artifact, port, { launcher: "node" });
    assert.ok(child.kill("SIGTERM"));
    const [code, signal] = await Promise.race([
      close,
      delay(5000, undefined, { ref: false }).then(() => assert.fail("Server did not stop after SIGTERM")),
    ]);
    assert.deepEqual([code, signal], [0, null]);
    await assert.rejects(() => fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) }),
      (error) => error.cause?.code === "ECONNREFUSED");
  });

  await t.test("Professional HTML keeps one Clerk-aware policy, without a Free policy in hydration data", async (t) => {
    const unavailable = createServer((socket) => socket.destroy()).listen(0, "127.0.0.1");
    await once(unavailable, "listening");
    t.after(() => promisify(unavailable.close.bind(unavailable))());
    const port = await unusedPort();
    const clerkHost = "close-desk-clerk.example.test";
    const settings = {
      APP_URL: "https://close-desk.example.test",
      ENABLE_PROFESSIONAL: "true",
      CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from(`${clerkHost}$`).toString("base64")}`,
      CLERK_SECRET_KEY: "sk_test_dummy",
      CLERK_WEBHOOK_SIGNING_SECRET: "whsec_dummy",
      DATABASE_URL: `postgresql://test:test-password@127.0.0.1:${unavailable.address().port}/test`,
      CLOSE_DESK_DB_CHECK_ON_START: "true",
    };
    const { child, close, logs } = await start(t, artifact, port, { launcher: "shadw", settings });
    assert.match(logs, /db:check: database/);
    assert.doesNotMatch(logs, /test-password/);
    const htmlFiles = (await readdir(join(artifact, "out"), { recursive: true })).filter((path) => path.endsWith(".html"));
    assert.ok(htmlFiles.includes("account/index.html") && htmlFiles.includes("deals/index.html"));
    for (const file of htmlFiles) {
      const staticHtml = await readFile(join(artifact, "out", file), "utf8");
      assert.equal(staticHtml.match(metaTag)?.[1], policy.contentSecurityPolicy.join("; "), file);
      assert.equal(staticHtml.split("Content-Security-Policy").length - 1, 1, file);
      const path = `/${file.replace(/(^|\/)index\.html$/, "$1")}`;
      const { response, body } = await request(t, port, path);
      assert.equal(response.status, 200);
      const hashes = [...new Set([...body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
        .filter(([, attrs, text]) => text && !/\bsrc\s*=/.test(attrs))
        .map(([, , text]) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`))];
      assert.ok(hashes.length);
      const csp = policy.contentSecurityPolicy.map((directive) => {
        if (directive.startsWith("script-src ")) return `script-src 'self' ${hashes.join(" ")}`;
        if (directive.startsWith("connect-src ")) return `connect-src 'self' https://${clerkHost}`;
        if (directive.startsWith("worker-src ")) return "worker-src blob:";
        return directive;
      });
      assert.equal(body.match(metaTag)?.[1], csp.join("; "), path);
      assert.equal(body.split("Content-Security-Policy").length - 1, 1, path);
      assert.equal(response.headers.get("content-security-policy"), [...csp, ...policy.headerOnlyDirectives].join("; "), path);
      for (const [name, value] of Object.entries(policy.headers)) assert.equal(response.headers.get(name), value, path);
      assert.equal(response.headers.get("strict-transport-security"), "max-age=31536000");
    }
    assert.equal((await request(t, port, "/api/health")).response.status, 200);
    assert.equal((await request(t, port, "/api/ready")).response.status, 503);
    assert.equal(JSON.parse((await request(t, port, "/api/config")).body).billingEnabled, false);
    assert.ok(child.kill("SIGTERM"));
    assert.deepEqual(await close, [0, null]);
  });
});
