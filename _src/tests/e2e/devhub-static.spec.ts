import { expect, test } from "@playwright/test";
import { addSelected, selectSampleFiles } from "./support";

test.skip(process.env.E2E_DEVHUB_STATIC !== "1", "Requires the DevHub static document root");

test("direct navigation works without a Node API or exposed project sources", async ({ page, request }) => {
  for (const [path, title] of [
    ["/", "Reconcile your apartment equity raise before closing."],
    ["/guide/", "File guide"],
    ["/reconcile/", "Select CSV files"],
    ["/tokenization/", "Custom tokenization"],
    ["/404.html", "This page does not exist"],
  ] as const) {
    expect((await page.goto(path))?.status(), path).toBe(200);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(page.locator('meta[http-equiv="Content-Security-Policy"]')).toHaveAttribute("content", /connect-src 'self'/);
  }
  expect((await request.get("/favicon.svg")).ok()).toBe(true);
  for (const path of ["/api/config", "/api/health", "/package.json", "/_src/package.json", "/_src/server/api.mjs"]) {
    expect((await request.get(path)).status(), path).toBe(404);
  }
  await page.goto("/account/");
  await expect(page.getByText("Sign-in is not available on this deployment.", { exact: false })).toBeVisible();
});

test("DevHub's HTTP 200 static fallback does not look like a temporary account outage", async ({ page, request }) => {
  const homepage = await request.get("/");
  await page.route("**/api/config", (route) => route.fulfill({ response: homepage }));

  await page.goto("/account/");
  await expect(page.getByText("Sign-in is not available on this deployment.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
  await page.getByRole("link", { name: "Open the Free workspace" }).click();
  await expect(page.getByRole("heading", { name: "Select CSV files" })).toBeVisible();
});

test("static navigation preserves the in-memory Free workspace", async ({ page }) => {
  await page.goto("/reconcile/");
  await selectSampleFiles(page);
  await page.getByTestId("preview-funding").getByRole("checkbox").check();
  await addSelected(page);

  const nav = page.getByRole("navigation", { name: "Primary" });
  await nav.getByRole("link", { name: "File guide" }).click();
  await expect(page.getByRole("heading", { name: "File guide" })).toBeVisible();
  await expect(nav).toContainText("In progress");
  await nav.getByRole("link", { name: /Reconcile/ }).click();
  await expect(page.getByTestId("total-approved")).toContainText("$5,000,000.00");
});
