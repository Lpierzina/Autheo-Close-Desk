import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";

test("the browser persists encrypted records across pages and serializes competing or aborted writes", async ({ page, context }) => {
  // Serve the production adapter as native modules in the test browser. This exercises
  // actual Web Crypto and IndexedDB without requiring a live subscription or fake database.
  await context.route("**/__close-desk-vault-test__/**", async (route) => {
    const file = new URL(route.request().url()).pathname.split("/").pop();
    if (file === "") {
      await route.fulfill({ contentType: "text/html", body: "<title>Browser vault test</title>" });
    } else if (file === "storage" || file === "crypto") {
      const source = await readFile(path.join(process.cwd(), "src", "vault", `${file}.ts`), "utf8");
      const { outputText } = transpileModule(source, { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } });
      await route.fulfill({ contentType: "text/javascript", body: outputText });
    } else {
      await route.abort();
    }
  });
  const url = "/__close-desk-vault-test__/";
  await page.goto(url);
  const other = await context.newPage();
  await other.goto(url);
  const first = await page.evaluate(async () => {
    const { vaultStorage } = await import(new URL("storage", location.href).href) as typeof import("@/vault/storage");
    const { makeKey, sealJson } = await import(new URL("crypto", location.href).href) as typeof import("@/vault/crypto");
    const namespace = "encrypted-browser-test";
    const { key, wrapped } = await makeKey(crypto, "test browser vault phrase", namespace);
    const catalog = await sealJson(crypto, key, namespace, ["SENSITIVE-DEAL-MARKER"], 4096);
    await vaultStorage.write(namespace, null, { version: 1, keyId: "test-key", commit: "initial", wrapped, catalog, deals: {} });
    return new TextDecoder().decode(catalog.data);
  });
  expect(first).not.toContain("SENSITIVE-DEAL-MARKER");

  const second = await other.evaluate(async () => {
    const { vaultStorage } = await import(new URL("storage", location.href).href) as typeof import("@/vault/storage");
    const { openJson, unlockKey } = await import(new URL("crypto", location.href).href) as typeof import("@/vault/crypto");
    const namespace = "encrypted-browser-test";
    const vault = (await vaultStorage.read(namespace))!;
    const key = await unlockKey(crypto, "test browser vault phrase", namespace, vault.wrapped);
    const decrypted = await openJson(crypto, key, namespace, vault.catalog, 4096);
    const wrongAccount = await vaultStorage.read("other-account");
    const commits = await Promise.allSettled(["tab-a", "tab-b"].map((commit) =>
      vaultStorage.write(namespace, vault.commit, { ...vault, commit }),
    ));
    const committed = (await vaultStorage.read(namespace))!;
    const lifetime = new AbortController();
    lifetime.abort();
    const aborted = await vaultStorage.write(namespace, committed.commit, { ...committed, commit: "aborted" }, lifetime.signal)
      .then(() => null, (error: { code?: string }) => error.code);
    const final = await vaultStorage.read(namespace);
    return {
      decrypted, wrongAccount, aborted, final: final?.commit,
      commits: commits.map((result) => result.status === "rejected" ? result.reason.code : result.status),
    };
  });
  expect(second).toMatchObject({ decrypted: ["SENSITIVE-DEAL-MARKER"], wrongAccount: null, aborted: "locked" });
  expect(second.commits.sort()).toEqual(["conflict", "fulfilled"]);
  expect(["tab-a", "tab-b"]).toContain(second.final);
});
