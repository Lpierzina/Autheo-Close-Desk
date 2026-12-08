import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import { assertNoCanaries, inspectIndexedDB, mockProfessional } from "./professional-support";
import { addSelected, browserStorage, confirmSnapshot, csv, documentException, download, goToStep, HEADER, openRow, selectCsv, unix } from "./support";

const artifacts = process.env.CLOSE_DESK_SCREENSHOTS;

function markedDeal() {
  const marker = `QD${randomBytes(6).toString("hex").toUpperCase()}`;
  const dashboardName = `Dashboard-${marker}`;
  const dealName = `Reconciliation-${marker}`;
  const unsavedName = `Unsaved-${marker}`;
  const investor = `Investor-${marker}`;
  const subscription = `Subscription-${marker}`;
  const transaction = `Wire-${marker}`;
  const note = `Documented excess funding for ${marker}`;
  const company = `Company-${marker}`;
  const logo = `Logo-${marker}.png`;
  const sourceNames = [`subscriptions-${marker}.csv`, `funding-${marker}.csv`, `allocations-${marker}.csv`] as const;
  const requested = "942879.38";
  const approved = "842879.38";
  const units = "842.87938";
  const vaultPassphrase = `Local vault ${marker}`;
  const backupPassphrase = `Encrypted backup ${marker}`;
  const restoredVaultPassphrase = `Restored vault ${marker}`;
  return {
    marker, dashboardName, dealName, unsavedName, investor, subscription, transaction, note, company, logo, sourceNames, requested, approved, units,
    vaultPassphrase, backupPassphrase, restoredVaultPassphrase, rowKey: `${subscription.toUpperCase()}::CLASS A`,
    canaries: [
      marker, dashboardName, dealName, unsavedName, investor, subscription, transaction, note, company, logo, ...sourceNames,
      requested, "942,879.38", "94287938", approved, "842,879.38", "84287938", units, vaultPassphrase, backupPassphrase, restoredVaultPassphrase,
    ],
  };
}

async function createVault(page: Page, passphrase: string) {
  await expect(page.getByRole("heading", { name: "Set up your local vault" })).toBeVisible();
  await page.getByLabel("Vault passphrase").fill(passphrase);
  await page.getByLabel("Repeat passphrase").fill(passphrase);
  await page.getByRole("button", { name: "Create vault" }).click();
  await expect(page.getByRole("heading", { name: "Active deals" })).toBeVisible();
}

async function openSavedDeal(page: Page, dashboardName: string) {
  const row = page.getByRole("listitem").filter({ hasText: dashboardName });
  await expect(row).toContainText("Confirmed");
  await row.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(/\/reconcile\/$/);
}

async function assertEncryptedRecords(page: Page, canaries: string[]) {
  const leaves = await inspectIndexedDB(page);
  const vault = leaves.filter(({ path }) => path.startsWith("autheo-close-desk-vault/vaults."));
  expect(vault).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: expect.stringMatching(/\.wrapped\.cipher$/), text: "AES-256-GCM" }),
    expect.objectContaining({ path: expect.stringMatching(/\.wrapped\.kdf$/), text: "PBKDF2-SHA256" }),
  ]));
  for (const ciphertextPath of [/\.wrapped\.box\.data$/, /\.catalog\.data$/, /\.deals\.[^.]+\.data$/]) {
    const stored = vault.find(({ path }) => ciphertextPath.test(path));
    expect(stored?.bytes?.length, `nonempty persisted ciphertext: ${ciphertextPath}`).toBeGreaterThan(16);
  }
  for (const { path, text, bytes } of leaves) {
    assertNoCanaries(`${path}: ${text ?? ""}`, canaries, "IndexedDB key and value");
    if (bytes) assertNoCanaries(Buffer.from(bytes), canaries, "IndexedDB binary value");
  }
  assertNoCanaries(JSON.stringify(await browserStorage(page)), canaries, "browser storage metadata");
  assertNoCanaries(JSON.stringify(await page.context().cookies()), canaries, "browser cookies");
}

// jsPDF compresses the page content. Resolve stream lengths from the PDF dictionaries
// so the test can check the actual private content of the downloaded file.
function pdfContent(bytes: Buffer) {
  const document = bytes.toString("latin1");
  return [...document.matchAll(/<<\n\/Length (\d+)\n\/Filter \/FlateDecode\n>>\nstream\n/g)].map((match) => {
    const start = match.index + match[0].length;
    return inflateSync(bytes.subarray(start, start + Number(match[1]))).toString("latin1");
  }).join("\n");
}

test("mock Clerk SDK + mock account API: Professional vault, local branded PDF and portable backup keep financial data private", async ({
  browser, page, context, baseURL,
}) => {
  const deal = markedDeal();
  const mock = await mockProfessional(context, baseURL!, true);
  await page.goto("/account/");
  const billing = page.getByRole("region", { name: "Subscription and features" });
  await expect(billing.getByText("Professional", { exact: true })).toBeVisible();
  await expect(billing).toContainText("Up to 10 active deals on this device");
  await expect(page.getByRole("button", { name: "Open billing portal" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Subscribe to Professional" })).toHaveCount(0);
  await page.getByRole("main").getByRole("link", { name: "My Deals" }).click();
  await createVault(page, deal.vaultPassphrase);
  await page.getByRole("button", { name: "New deal" }).click();
  await page.getByLabel("Dashboard label").fill(deal.dashboardName);
  await page.getByRole("button", { name: "Create and open" }).click();
  await expect(page).toHaveURL(`${baseURL}/reconcile/`);
  const controls = page.getByRole("complementary", { name: "Saved deal controls" });
  await expect(controls).toContainText(deal.dashboardName);
  await expect(controls).toContainText("Saved on this device");

  await page.getByLabel("Deal name").fill(deal.dealName);
  await selectCsv(page, "subscriptions", deal.sourceNames[0], csv(HEADER.subscriptions, [
    `${deal.subscription},${deal.investor},Class A,${deal.requested},USD,signed,`,
  ]));
  await selectCsv(page, "funding", deal.sourceNames[1], csv(HEADER.funding, [
    `${deal.transaction},${deal.subscription},,${deal.requested},USD,cleared,2026-10-27,`,
  ]));
  await selectCsv(page, "allocations", deal.sourceNames[2], csv(HEADER.allocations, [
    `${deal.subscription},Class A,${deal.approved},${deal.units},USD`,
  ]));
  await addSelected(page);
  await openRow(page, deal.rowKey);
  await documentException(page, "EXCESS_FUNDING", deal.note);
  await goToStep(page, "export");
  await expect(page.getByRole("heading", { name: "Professional reports" })).toBeVisible();
  await expect(page.getByTestId("professional-report-register")).toBeDisabled();
  await confirmSnapshot(page);
  await expect(page.getByTestId("professional-report-register")).toBeEnabled();
  await expect(controls).toContainText("Unsaved changes");
  await controls.getByRole("button", { name: "Save changes" }).click();
  await expect(controls).toContainText("Current reconciliation saved.");
  await expect(controls).toContainText("Saved on this device");
  await assertEncryptedRecords(page, deal.canaries);

  // With the reports chunk loaded, generation and logo preparation are entirely offline.
  await page.waitForLoadState("networkidle");
  const offlineStart = mock.log.mark();
  await context.setOffline(true);
  try {
    await page.getByLabel("Company name").fill(deal.company);
    const logo = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 8;
      const brush = canvas.getContext("2d")!;
      brush.fillStyle = "#bf3764";
      brush.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
    });
    await page.getByLabel("Company logo").setInputFiles({
      name: deal.logo, mimeType: "image/png", buffer: Buffer.from(logo, "base64"),
    });
    await expect(page.getByText("Logo ready for PDFs.")).toBeVisible();
    const [report] = await Promise.all([page.waitForEvent("download"), page.getByTestId("professional-report-reconciliation").click()]);
    expect(report.suggestedFilename()).toBe(`${deal.dealName.toLowerCase()}-investor-reconciliation.pdf`);
    expect(report.url()).toMatch(/^blob:/);
    const pdf = await readFile(await report.path());
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.toString("latin1")).toContain("/Subtype /Image");
    const content = pdfContent(pdf);
    for (const value of [deal.company, deal.dealName, deal.investor, deal.approved, deal.note, "Confirmed snapshot"]) {
      expect(content).toContain(value);
    }
    if (artifacts) await page.locator("#professional-reports").screenshot({ path: path.join(artifacts, "professional_reports_mock_account.png") });
    expect((await mock.log.since(offlineStart)).network).toEqual([]);
  } finally {
    await context.setOffline(false);
  }

  // Force account traffic while the tab still holds the private reconciliation.
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Account" }).click();
  const beforeRefresh = mock.log.mark();
  const reverified = page.waitForResponse(`${baseURL}/api/entitlements`);
  await page.getByRole("button", { name: "Check subscription status" }).click();
  await expect(page.getByRole("status").filter({ hasText: /^Active$/ })).toBeVisible();
  await reverified;
  expect((await mock.log.since(beforeRefresh)).network.map(({ url }) => url)).toEqual(expect.arrayContaining([
    `${baseURL}/api/subscription`, `${baseURL}/api/entitlements`,
  ]));

  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: /^Reconcile/ }).click();
  await expect(page.getByLabel("Deal name")).toHaveValue(deal.dealName);
  await page.getByLabel("Deal name").fill(deal.unsavedName);
  await expect(controls).toContainText("Unsaved changes");
  await controls.getByRole("button", { name: "Lock vault" }).click();
  await page.getByRole("dialog", { name: "Discard unsaved work?" }).getByRole("button", { name: "Lock vault" }).click();
  await expect(controls).toContainText("Professional deal vault is locked");
  await expect(page.getByLabel("Deal name")).toHaveValue("");
  await controls.getByRole("link", { name: "Go to deal dashboard" }).click();
  const row = page.getByRole("listitem").filter({ hasText: deal.dashboardName });
  await expect(page.getByRole("heading", { name: "Unlock your local vault" })).toBeVisible();
  await expect(row).toHaveCount(0);
  await page.reload(); // Reload cannot recover the saved label or plaintext session without the passphrase.
  await expect(page.getByRole("heading", { name: "Unlock your local vault" })).toBeVisible();
  await page.getByLabel("Vault passphrase").fill("intentionally wrong passphrase");
  await page.getByRole("button", { name: "Unlock vault" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("The passphrase is incorrect");
  await expect(row).toHaveCount(0);
  await page.getByLabel("Vault passphrase").fill(deal.vaultPassphrase);
  await page.getByRole("button", { name: "Unlock vault" }).click();
  await openSavedDeal(page, deal.dashboardName);
  await expect(page.getByLabel("Deal name")).toHaveValue(deal.dealName);
  await goToStep(page, "export");
  await expect(page.getByTestId("confirmed")).toBeVisible();
  const register = await download(page, "download-register");
  expect(unix(register.text)).toContain(`${deal.investor},Class A,${deal.subscription},${deal.approved},${deal.units},USD`);

  await controls.getByRole("link", { name: "Deal dashboard" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: deal.dashboardName })).toContainText("Ownership: Confirmed");
  if (artifacts) await page.screenshot({ path: path.join(artifacts, "professional_dashboard_mock_account.png"), fullPage: true });
  await page.getByRole("button", { name: "Back up all" }).click();
  await page.getByLabel("Backup passphrase").fill(deal.backupPassphrase);
  await page.getByLabel("Repeat passphrase").fill(deal.backupPassphrase);
  const [backup] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download encrypted backup" }).click()]);
  expect(backup.url()).toMatch(/^blob:/);
  expect(backup.suggestedFilename()).toMatch(/^close-desk-vault-\d{4}-\d{2}-\d{2}\.closedesk$/);
  const backupFile = await readFile(await backup.path());
  const envelope = JSON.parse(backupFile.toString("utf8"));
  expect(envelope).toMatchObject({
    format: "autheo-close-desk-encrypted-backup", version: 1, key: { cipher: "AES-256-GCM", kdf: "PBKDF2-SHA256" },
  });
  const payload = Buffer.from(envelope.payload.data, "base64");
  expect(payload.length).toBeGreaterThan(16);
  assertNoCanaries(backupFile, deal.canaries, "downloaded backup envelope");
  assertNoCanaries(payload, deal.canaries, "decoded backup ciphertext");
  assertNoCanaries(page.url(), deal.canaries, "address bar");

  const fresh = await browser.newContext({ baseURL, acceptDownloads: true });
  try {
    const freshMock = await mockProfessional(fresh, baseURL!, true);
    const restored = await fresh.newPage();
    await restored.goto("/deals/");
    await createVault(restored, deal.restoredVaultPassphrase);
    await expect(restored.getByText("No active deals")).toBeVisible(); // Same mocked account, no sync.
    await restored.getByRole("button", { name: "Restore backup" }).click();
    await restored.getByLabel("Encrypted backup file").setInputFiles({
      name: backup.suggestedFilename(), mimeType: "application/json", buffer: backupFile,
    });
    await restored.getByLabel("Backup passphrase").fill(deal.backupPassphrase);
    await restored.getByRole("button", { name: "Restore deals" }).click();
    await expect(restored.getByText("Restored 1 deal as new copies.")).toBeVisible();
    await assertEncryptedRecords(restored, deal.canaries);
    await openSavedDeal(restored, deal.dashboardName);
    await expect(restored.getByLabel("Deal name")).toHaveValue(deal.dealName);
    await openRow(restored, deal.rowKey);
    await expect(restored.getByTestId("exception-EXCESS_FUNDING")).toContainText(deal.note);
    await goToStep(restored, "export");
    await expect(restored.getByTestId("confirmed")).toBeVisible();
    expect(await download(restored, "download-register")).toEqual(register);
    assertNoCanaries(restored.url(), deal.canaries, "fresh-context address bar");
    await freshMock.assertTraffic(deal.canaries);
  } finally {
    await fresh.close();
  }
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Account" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: /^Reconcile/ }).click();
  await expect(page.getByLabel("Deal name")).toHaveValue("");
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "My Deals" }).click();
  await expect(page.getByRole("heading", { name: "My Deals" })).toBeVisible();
  await expect(page.getByText("Sign in with a Professional account to open your encrypted vault.")).toBeVisible();
  await expect(page.getByText(deal.dashboardName, { exact: true })).toHaveCount(0);
  await mock.assertTraffic(deal.canaries, { accountPageVisited: true });
});

test("mock Clerk SDK + mock account API: a signed-in Free account is denied the Professional vault and reports", async ({ page, context, baseURL }) => {
  const mock = await mockProfessional(context, baseURL!, false);
  await page.goto("/account/");
  const billing = page.getByRole("region", { name: "Subscription and features" });
  await expect(billing.getByText("Free", { exact: true })).toBeVisible();
  await expect(billing.getByRole("status")).toHaveText("No subscription");
  await expect(page.getByRole("button", { name: "Subscribe to Professional" })).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "My Deals" }).click();
  await expect(page.getByRole("heading", { name: "My Deals" })).toBeVisible();
  await expect(page.getByRole("status")).toContainText("A verified Professional subscription is required");
  await expect(page.getByRole("button", { name: /Create vault|Unlock vault|New deal|Restore backup/ })).toHaveCount(0);
  await page.getByRole("main").getByRole("link", { name: "Open the Free workspace" }).click();
  await expect(page.getByRole("heading", { name: "Select CSV files" })).toBeVisible();
  await goToStep(page, "export");
  await expect(page.getByTestId("export-blocked")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Professional reports" })).toHaveCount(0);
  await expect(page.getByTestId("professional-report-register")).toHaveCount(0);
  await expect(page.getByRole("complementary", { name: "Saved deal controls" })).toHaveCount(0);
  expect((await browserStorage(page)).databases).toEqual([]);
  await mock.assertTraffic([], { accountPageVisited: true });
});
