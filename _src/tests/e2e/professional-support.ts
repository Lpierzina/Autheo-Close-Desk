import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import { NetworkLog } from "./support";

const publishableKey = `pk_test_${Buffer.from("close-desk.invalid$").toString("base64")}`;
const accountId = "user_close_desk_playwright";
const token = "playwright-mock-clerk-session-token";

// Find the Clerk export in this production build instead of pinning hashed filenames or
// module IDs. This is intentionally specific to the current Turbopack standalone chunk:
// if the compiler starts sharing this chunk or changes its registration, fail loudly.
function clerkChunk() {
  const dir = path.resolve(__dirname, "../../out/_next/static/chunks");
  const matches = readdirSync(dir).filter((file) => file.endsWith(".js")).flatMap((file) => {
    const js = readFileSync(path.join(dir, file), "utf8");
    if (!js.includes('e.s(["Clerk",0,')) return [];
    const registration = /^(\(globalThis\.TURBOPACK\|\|\(globalThis\.TURBOPACK=\[\]\)\)\.push\(\["object"==typeof document\?document\.currentScript:void 0,\d+,)[a-z]=>\{/.exec(js)?.[1];
    if (!registration) throw new Error("Expected a standalone production Turbopack Clerk chunk");
    expect(js.match(/,\d+,(?:[a-z]|\([a-z,]+\))=>\{/g)?.length, "replacing Clerk must not remove other module factories").toBe(1);
    expect(js, "the only module must end by exporting Clerk").toMatch(/e\.s\(\["Clerk",0,[a-z]+\]\)\}\]\);?\s*$/);
    return [{ route: `/_next/static/chunks/${file}`, registration }];
  });
  expect(matches, "one locally built Clerk chunk to intercept (run npm run build first)").toHaveLength(1);
  return matches[0]!;
}

export async function mockProfessional(context: BrowserContext, baseURL: string, professional: boolean) {
  const chunk = clerkChunk();
  const log = new NetworkLog(context);
  await context.route(`${baseURL}${chunk.route}`, async (route) => {
    // Replace only the optional Clerk SDK. The production AccountProvider still loads
    // Clerk, gets the session token, calls entitlement APIs, and gates the real UI.
    // Neither the page nor its CSP is rewritten.
    const body = `${chunk.registration}e=>{
      class Clerk {
        constructor(key) {
          if (key !== ${JSON.stringify(publishableKey)}) throw Error("Unexpected Clerk publishable key");
          this.session = { user: { id: ${JSON.stringify(accountId)} }, getToken: async () => ${JSON.stringify(token)} };
        }
        async load(options) {
          const home = location.origin + "/account/";
          if (options.telemetry !== false ||
              JSON.stringify(options.allowedRedirectOrigins) !== JSON.stringify([location.origin]) ||
              options.signInForceRedirectUrl !== home || options.signUpForceRedirectUrl !== home ||
              options.afterSignOutUrl !== home) throw Error("Unexpected Clerk options");
        }
        addListener(callback, options) {
          this.listener = callback;
          if (!options?.skipInitialEmit) callback({ session: this.session });
          return () => { this.listener = undefined; };
        }
        async signOut() {
          this.session = null;
          this.listener?.({ session: null });
        }
      }
      e.s(["Clerk",0,Clerk])
    }]);`;
    await route.fulfill({ contentType: "text/javascript", body });
  });
  await context.route(`${baseURL}/api/config`, (route) => route.fulfill({ json: {
    clerkPublishableKey: publishableKey, professionalEnabled: true, billingEnabled: true,
  } }));
  await context.route(`${baseURL}/api/entitlements`, (route) => route.fulfill({ json: {
    professional, dealLimit: professional ? 10 : 0,
    validUntil: professional ? new Date(Date.now() + 3_600_000).toISOString() : null,
  } }));
  await context.route(`${baseURL}/api/subscription`, (route) => route.fulfill({ json: {
    subscription: { status: professional ? "active" : "none" },
  } }));
  await context.route(`${baseURL}/api/me`, (route) => route.fulfill({ json: {
    id: accountId, primaryEmail: "closing-team@example.test", emailVerified: professional,
    firstName: "Casey", lastName: "Morgan", status: "active", createdAt: "2025-02-13T12:00:00Z",
    preferences: { theme: "system", companyName: null, jobTitle: null, accountType: null },
  } }));
  await context.route(`${baseURL}/api/preferences`, (route) => route.fulfill({ json: {
    theme: "system",
  } }));

  return {
    log,
    async assertTraffic(canaries: string[], { accountPageVisited = false } = {}) {
      const { network } = await log.since();
      expect(network.some(({ url }) => url === `${baseURL}${chunk.route}`), "real app requested the mocked lazy Clerk asset").toBe(true);
      expect(network.some(({ url }) => url === `${baseURL}/api/config`)).toBe(true);
      expect(network.some(({ url }) => url === `${baseURL}/api/entitlements`)).toBe(true);
      expect(network.some(({ url }) => url === `${baseURL}/api/subscription`)).toBe(accountPageVisited);
      expect(network.some(({ url }) => url === `${baseURL}/api/me`)).toBe(accountPageVisited);
      for (const { url, method, body, headers } of network) {
        const address = new URL(url);
        expect(address.origin, url).toBe(baseURL);
        expect(method, url).toBe("GET");
        expect(body, url).toBeNull();
        if (address.pathname.startsWith("/api/")) {
          expect(["/api/config", "/api/entitlements", "/api/subscription", "/api/me", "/api/preferences"]).toContain(address.pathname);
          expect(address.search, "account traffic/query must not include any deal context").toBe("");
          expect(headers.authorization, url).toBe(address.pathname === "/api/config" ? undefined : `Bearer ${token}`);
          expect(headers.cookie, url).toBeUndefined();
        }
        assertNoCanaries(`${url}\n${body ?? ""}\n${JSON.stringify(headers)}`, canaries, "request URL, body and headers");
      }
      expect(log.failed, "failed requests also matter for privacy").toEqual([]);
      expect(log.sockets).toEqual([]);
    },
  };
}

export function assertNoCanaries(value: string | Buffer, canaries: string[], surface: string) {
  const bytes = typeof value === "string" ? value : value.toString("latin1");
  for (const canary of canaries) {
    for (const needle of new Set([
      canary, encodeURIComponent(canary), Buffer.from(canary).toString("base64"), Buffer.from(canary, "utf16le").toString("latin1"),
    ])) expect(bytes.toLowerCase(), `${surface}: leaked canary ${canary}`).not.toContain(needle.toLowerCase());
  }
}

/** Read actual persisted keys/values, preserving ArrayBuffers instead of JSON-stringifying them to {}. */
export async function inspectIndexedDB(page: Page) {
  return page.evaluate(async () => {
    const leaves: { path: string; text?: string; bytes?: number[] }[] = [];
    async function read(value: unknown, path: string): Promise<void> {
      if (value instanceof ArrayBuffer) {
        leaves.push({ path, bytes: Array.from(new Uint8Array(value)) });
      } else if (ArrayBuffer.isView(value)) {
        leaves.push({ path, bytes: Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) });
      } else if (value instanceof Blob) {
        await read(await value.arrayBuffer(), path);
      } else if (value instanceof Map || value instanceof Set) {
        await read([...value], path);
      } else if (value && typeof value === "object") {
        for (const [field, item] of Object.entries(value)) await read(item, `${path}.${field}`);
      } else {
        leaves.push({ path, text: String(value) });
      }
    }

    for (const { name } of await indexedDB.databases()) {
      if (!name) continue;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        for (const store of db.objectStoreNames) {
          const records = await new Promise<{ key: IDBValidKey; value: unknown }[]>((resolve, reject) => {
            const records: { key: IDBValidKey; value: unknown }[] = [];
            const request = db.transaction(store).objectStore(store).openCursor();
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const cursor = request.result;
              if (!cursor) return resolve(records);
              records.push({ key: cursor.key, value: cursor.value });
              cursor.continue();
            };
          });
          await read(records, `${name}/${store}`);
        }
      } finally {
        db.close();
      }
    }
    return leaves;
  });
}
