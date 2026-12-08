import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { mockProfessional } from "./professional-support";

test("account API errors stay retryable and recovery loads the signed-in account", async ({ baseURL, context, page }) => {
  await mockProfessional(context, baseURL!, false);
  let response = 0;
  await context.route(`${baseURL}/api/config`, (route) => {
    switch (response++) {
      case 0: return route.fulfill({ status: 503, contentType: "text/html", body: "<h1>Service unavailable</h1>" });
      case 1: return route.fulfill({ json: { professionalEnabled: true, billingEnabled: false } });
      default: return route.fallback();
    }
  });

  await page.goto("/account/");
  const identity = page.getByRole("region", { name: "Close Desk account" });
  const retry = identity.getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible();
  for (let attempt = 0; attempt < 2; attempt++) {
    const config = page.waitForResponse(`${baseURL}/api/config`);
    await retry.click();
    await config;
  }
  await expect(identity).toContainText("Casey Morgan");
});

test("account settings show identity and plan; optional profile and theme stay separate from deal data", async ({ baseURL, context, page }) => {
  const { log } = await mockProfessional(context, baseURL!, false);
  let preferences: { theme: string; companyName: string | null; jobTitle: string | null; accountType: string | null; tokenizationInquiry: boolean } = {
    theme: "dark", companyName: null, jobTitle: null, accountType: null, tokenizationInquiry: false,
  };
  const patches: unknown[] = [];
  let failNextSave = true;
  let emailVerified = false;
  await context.route(`${baseURL}/api/me`, (route) => route.fulfill({ json: {
    id: "user_close_desk_playwright", primaryEmail: "closing-team@example.test", emailVerified,
    firstName: "Casey", lastName: "Morgan", status: "active", createdAt: "2025-02-13T12:00:00Z",
    preferences,
  } }));
  await context.route(`${baseURL}/api/preferences`, (route) => route.fulfill({ json: { theme: preferences.theme } }));
  await context.route(`${baseURL}/api/me/preferences`, async (route) => {
    const request = route.request();
    expect(await request.headerValue("authorization")).toBe("Bearer playwright-mock-clerk-session-token");
    expect(await request.headerValue("cookie")).toBeNull();
    expect(request.method()).toBe("PATCH");
    const patch = request.postDataJSON();
    patches.push(patch);
    if (failNextSave) {
      failNextSave = false;
      return route.fulfill({ status: 503, json: { error: "service_unavailable" } });
    }
    preferences = { ...preferences, ...patch };
    return route.fulfill({ json: preferences });
  });
  await page.goto("/account/");
  const identity = page.getByRole("region", { name: "Close Desk account" });
  await expect(identity).toContainText("Casey Morgan");
  await expect(identity).toContainText("closing-team@example.test");
  await expect(identity.getByText("Not verified", { exact: true })).toBeVisible();
  await expect(identity).toContainText("Account status");
  await expect(identity).toContainText("Member since");
  await expect(identity.getByRole("button", { name: "Manage profile and security" })).toBeVisible();
  const billing = page.getByRole("region", { name: "Subscription and features" });
  await expect(billing).toContainText("Free");
  await expect(billing).toContainText("No subscription");
  const subscribe = billing.getByRole("button", { name: "Subscribe to Professional" });
  await expect(subscribe).toBeDisabled();
  await expect(billing).toContainText("Verify your email in Clerk");
  emailVerified = true;
  await billing.getByRole("button", { name: "Check subscription status" }).click();
  await expect(subscribe).toBeEnabled();
  await expect(identity.getByText("Verified", { exact: true })).toBeVisible();

  const profile = page.getByRole("region", { name: "Business profile (optional)" });
  const screenshotDir = process.env.ACCOUNT_SCREENSHOT_DIR;
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, "account_optional_onboarding.png"), fullPage: true, animations: "disabled" });
  await profile.getByRole("button", { name: "Skip for now" }).click();
  await expect(profile.getByLabel("Company name")).toHaveCount(0);
  expect(patches).toEqual([]);
  await profile.getByRole("button", { name: "Add business details" }).click();
  await profile.getByLabel("Company name").fill("Example Management");
  await profile.getByLabel("Job title").fill("Controller");
  await profile.getByLabel("Account type").selectOption("fund_administrator");
  await profile.getByRole("button", { name: "Save business profile" }).click();
  await expect(profile.getByRole("alert")).toContainText("Could not save your business profile");
  await expect(profile.getByLabel("Job title")).toHaveValue("Controller");
  await profile.getByRole("button", { name: "Save business profile" }).click();
  await expect(profile.getByRole("status")).toContainText("Business profile saved.");
  const businessPatch = { companyName: "Example Management", jobTitle: "Controller", accountType: "fund_administrator" };
  expect(patches).toEqual([businessPatch, businessPatch]);

  await page.reload();
  await expect(profile).toContainText("Fund administrator");
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, "account_saved_profile.png"), fullPage: true, animations: "disabled" });
  await profile.getByRole("button", { name: "Edit business profile" }).click();
  await profile.getByLabel("Job title").clear();
  await profile.getByRole("button", { name: "Save business profile" }).click();
  await expect(profile).not.toContainText("Controller");
  expect(patches.at(-1)).toEqual({ jobTitle: null });

  const theme = page.getByRole("region", { name: "Account theme preference" });
  await theme.getByRole("button", { name: "Apply saved account theme" }).click();
  await expect(theme.getByRole("status")).toHaveText("Account theme applied on this device.");
  await theme.getByRole("button", { name: "Save current theme to account" }).click();
  await expect(theme.getByRole("status")).toHaveText("Theme saved to your account.");
  expect(patches.at(-1)).toEqual({ theme: "dark" });

  const inquiry = page.getByRole("region", { name: "Custom tokenization interest (optional)" });
  await inquiry.getByRole("button", { name: "Register interest" }).click();
  await expect(inquiry.getByRole("status")).toHaveText("Interest registered.");
  expect(patches.at(-1)).toEqual({ tokenizationInquiry: true });
  await page.reload();
  await inquiry.getByRole("button", { name: "Withdraw interest" }).click();
  await expect(inquiry.getByRole("button", { name: "Register interest" })).toBeVisible();
  expect(patches.at(-1)).toEqual({ tokenizationInquiry: false });
  expect((await log.since()).network.every(({ url }) => new URL(url).origin === baseURL)).toBe(true);

  await identity.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect(page.getByText("closing-team@example.test")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open the Free workspace" })).toBeVisible();
});
