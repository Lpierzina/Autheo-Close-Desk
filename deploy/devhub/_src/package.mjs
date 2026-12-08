import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const project = join(root, "deploy/devhub");
const check = process.argv[2] === "--check";

async function files(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  if (entries.some((entry) => !entry.isDirectory() && !entry.isFile())) {
    throw new Error(`Unexpected non-file entry in ${dir}`);
  }
  return entries.filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();
}

// Next normally assigns a random build ID. Give the static release its own
// content-based ID so rebuilds can be compared without changing the Node build.
const hash = createHash("sha256");
const inputs = [
  "package-lock.json", "package.json", "next.config.ts", "postcss.config.mjs",
  "tsconfig.json", "scripts/static-csp.mjs", "security-headers.json",
  ...(await files(join(root, "src"))).map((file) => join("src", file)),
  ...(await files(join(root, "public")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  })).map((file) => join("public", file)),
];
for (const file of inputs) {
  hash.update(file.replaceAll("\\", "/")).update("\0");
  hash.update(createHash("sha256").update(await readFile(join(root, file))).digest());
}

const build = spawnSync("npm", ["run", "build"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, CLOSE_DESK_STATIC_BUILD_ID: hash.digest("hex").slice(0, 20) },
});
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);

function config(outputDirectory, headers) {
  return JSON.stringify({
    framework: null,
    installCommand: "",
    buildCommand: "",
    outputDirectory,
    cleanUrls: true,
    fluid: true,
    headers,
  }, null, 2) + "\n";
}

const staging = await mkdtemp(join(project, "_src/.stage-"));
try {
  const site = join(staging, "site");
  const output = join(root, "out");
  await mkdir(site);
  await cp(output, site, { recursive: true });

  const policy = JSON.parse(await readFile(join(root, "security-headers.json"), "utf8"));
  const headers = [{
    source: "/(.*)",
    headers: Object.entries(policy.headers).map(([key, value]) => ({ key, value })),
  }];
  await writeFile(join(staging, "vercel.json"), config("site", headers));
  await writeFile(join(site, "vercel.json"), config(".", headers));
  await cp(join(project, "_src/favicon.svg"), join(site, "favicon.svg"));
  for (const file of (await files(site)).filter((file) => file.endsWith(".html"))) {
    const path = join(site, file);
    const html = await readFile(path, "utf8");
    const csp = /<head><meta http-equiv="Content-Security-Policy"[^>]+>/;
    if (!csp.test(html)) throw new Error(`Missing static CSP in ${file}`);
    // Keep the existing theme-specific icons and the CSP produced by npm run build.
    await writeFile(path, html.replace(csp, '$&<link rel="icon" href="/favicon.svg" type="image/svg+xml">'));
  }

  if (check) {
    const expected = await files(staging);
    const stale = (await Promise.all(expected.map(async (file) => {
      const current = await readFile(join(project, file)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      return current?.equals(await readFile(join(staging, file))) ? null : file;
    }))).filter(Boolean);
    if (!stale.length) {
      const current = (await files(join(project, "site"))).map((file) => join("site", file));
      stale.push(...current.filter((file) => !expected.includes(file)));
    }
    if (stale.length) {
      throw new Error(`DevHub output is stale (${stale[0]}). Run npm run build:devhub and commit the regenerated files.`);
    }
    console.log("The DevHub static files match a fresh build.");
  } else {
    await rm(join(project, "site"), { recursive: true, force: true });
    await rename(site, join(project, "site"));
    await rename(join(staging, "vercel.json"), join(project, "vercel.json"));
    console.log("Generated the DevHub static site in deploy/devhub/site/.");
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}
