import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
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

async function start(t, cwd, port, { direct = false, explicitHost = false } = {}) {
  const started = performance.now();
  const child = spawn(direct ? process.execPath : "npm", direct ? ["scripts/serve.mjs"] : ["start"], {
    cwd,
    env: { ...env, PORT: String(port), ...(explicitHost ? { HOST: "0.0.0.0" } : {}) },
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
  return { child, close };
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
  for (const path of ["package.json", "package-lock.json", "scripts/serve.mjs", "server", "security-headers.json", "out"]) {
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
    const { child, close } = await start(t, artifact, port, { direct: true });
    assert.ok(child.kill("SIGTERM"));
    const [code, signal] = await Promise.race([
      close,
      delay(5000, undefined, { ref: false }).then(() => assert.fail("Server did not stop after SIGTERM")),
    ]);
    assert.deepEqual([code, signal], [0, null]);
    await assert.rejects(() => fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) }),
      (error) => error.cause?.code === "ECONNREFUSED");
  });
});
