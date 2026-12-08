import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";

const app = new URL("../../", import.meta.url);
const project = new URL("../", app);
const read = (file) => readFile(new URL(file, project), "utf8");

test("DevHub serves only the prebuilt Free output and retains the shared edge headers", async () => {
  const { headers } = JSON.parse(await readFile(new URL("security-headers.json", app), "utf8"));
  for (const [file, outputDirectory] of [["vercel.json", "site"], ["site/vercel.json", "."]]) {
    assert.deepEqual(JSON.parse(await read(file)), {
      framework: null,
      installCommand: "",
      buildCommand: "",
      outputDirectory,
      cleanUrls: true,
      fluid: true,
      headers: [{ source: "/(.*)", headers: Object.entries(headers).map(([key, value]) => ({ key, value })) }],
    });
  }
  assert.deepEqual(JSON.parse(await read("fluid.json")), {
    project: "autheo-close-desk-free",
    static_dir: "site",
    routes: [{ pattern: "/", target: "static" }],
  });
  assert.match(await read("index.html"), /http-equiv="refresh" content="0;url=site\/"/);
  assert.match(await read(".vercelignore"), /^\/_src\/$/m);
});

test("a default Git import sees no install, framework or container marker at the repository root", async () => {
  const entries = await readdir(project);
  assert.deepEqual(entries.filter((name) =>
    /^(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|Dockerfile(?:\..*)?|next\.config\..*)$/.test(name)), []);
  const { scripts } = JSON.parse(await read("_src/package.json"));
  assert.equal(scripts.start, "node scripts/serve.mjs");
  assert.match(await read("_src/Dockerfile"), /CMD \["sh", "scripts\/shadw-start\.sh"\]/);
});
