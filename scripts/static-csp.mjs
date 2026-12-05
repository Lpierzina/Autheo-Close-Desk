import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../out/", import.meta.url));
const policy = JSON.parse(await readFile(new URL("../security-headers.json", import.meta.url), "utf8"));
const meta = `<meta http-equiv="Content-Security-Policy" content="${policy.contentSecurityPolicy.join("; ")}">`;

// Keep the fallback in the exported HTML, not in React's hydration/navigation payload.
// Otherwise React can reinsert the build-time Free policy on the Professional origin.
const files = (await readdir(root, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith(".html"));
if (!files.length) throw new Error("No exported HTML files found for the static CSP.");
await Promise.all(files.map(async (entry) => {
  const file = join(entry.parentPath, entry.name);
  const html = await readFile(file, "utf8");
  if (!html.includes("<head>")) throw new Error(`Missing <head> in ${entry.name}`);
  await writeFile(file, html.replace("<head>", `<head>${meta}`));
}));
