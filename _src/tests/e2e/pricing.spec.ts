import path from "node:path";
import { expect, test } from "@playwright/test";

test("pricing preserves anonymous access and advertises what is actually available", async ({ page }) => {
  await page.goto("/");
  const pricing = page.getByRole("region", { name: "From a first close to repeat deals" });
  await expect(pricing.getByRole("heading", { name: "Free" })).toBeVisible();
  await expect(pricing.getByText("$99", { exact: true })).toBeVisible();
  await expect(pricing.getByText("Coming soon", { exact: true })).toHaveCount(2);
  const privacy = page.getByRole("region", { name: "Privacy and security" });
  await expect(privacy).toContainText("Your financial records are processed in your browser.");
  await expect(privacy).toContainText("Clerk handles sign-in and identity, and Stripe handles payments.");
  await expect(privacy).toContainText("optional business profile details");
  if (process.env.CLOSE_DESK_SCREENSHOTS) {
    await pricing.screenshot({ path: path.join(process.env.CLOSE_DESK_SCREENSHOTS, "close_desk_pricing.png") });
  }
  await pricing.getByRole("link", { name: "Get Professional" }).click();
  await expect(page.getByRole("heading", { name: "Account settings" })).toBeVisible();
  await expect(page.getByText("Sign-in is not available on this deployment.")).toBeVisible();
  await page.getByRole("link", { name: "Open the Free workspace" }).click();
  await expect(page.getByRole("heading", { name: "Select CSV files" })).toBeVisible();
});
