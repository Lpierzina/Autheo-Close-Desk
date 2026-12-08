# Autheo Close Desk

Reconcile an apartment equity raise before closing. Close Desk compares subscription, funding, and sponsor-approved allocation CSVs, explains discrepancies, and produces a reviewed ownership register export for the administrator. It never moves money, issues units, or initiates a refund. Its output is not the official legal register.

- **Free:** no account required, one in-memory workspace, synthetic sample walkthrough, reconciliation, allocation review, and basic CSV exports. Once the anonymous workbench has loaded, reconciliation and export work offline.
- **Professional ($99 USD/month):** up to 10 active deals in an encrypted browser vault, portable encrypted backups, branded browser-generated PDFs, and deterministic tokenization readiness checks.
- **Business, Enterprise and custom Autheo tokenization services:** coming soon.

Your financial records are processed in your browser. Autheo manages your account and subscription separately from your private deal records. Signing in does not sync deals between devices. See [architecture](docs/ARCHITECTURE.md), [security and privacy](docs/SECURITY_AND_PRIVACY.md), and [backup and recovery](docs/BACKUP_AND_RECOVERY.md).

## Reconcile a deal

1. **Select files:** one CSV each for signed subscription evidence, bank/escrow funding records and approved allocations. Preview row counts, map columns and check validation before adding. Later files can add or correct records; duplicates never count twice.
2. **Review matches:** compare signed commitments, net cleared funds and approved allocations as distinct values. Matches use subscription IDs or a reference linked uniquely by the subscriptions file, not names or amounts. Calculations use exact decimal arithmetic. Clearances are as recorded, not independently confirmed.
3. **Resolve exceptions:** compare source records and document decisions. Blocking exceptions need corrected evidence; a note cannot clear them. Approved amounts and units come from the sponsor’s allocation records, never from cleared amounts.
4. **Export:** confirm the reviewed snapshot to download the formula-safe register CSV. An exceptions CSV can be produced even before confirmation. Professional reports are produced locally under Export; the reviewed ownership PDF uses the confirmed snapshot.

On `/`, select **Try with sample data** for a guided synthetic deal. `SUB-1012` has $100,000 signed and $100,000 cleared across two wires but only $90,000 and 90 units approved; the walkthrough shows how to record this distinction. The corrected sample confirms to the known-good register in [`_src/fixtures/demo/expected/ownership-register.csv`](_src/fixtures/demo/expected/ownership-register.csv). Regenerate fixtures with `npm run fixtures:generate` from `_src/`. `/guide/` documents CSV fields, validation, and source limits. Each file is capped at 4 MB, 20,000 data rows, and 60 columns.

The original Autheo marks, green stencil artwork, local Inter font and Light/Dark/System themes remain in use. Brand inputs and their source hashes are in `_src/brand/`; from `_src/`, `npm run assets:brand` rebuilds the web copies.

## Develop and test

Use Node 22 ([`_src/.nvmrc`](_src/.nvmrc)). Run application commands from `_src/`:

```bash
cd _src
npm ci
npm run dev            # frontend-only development
npm run lint
npm run typecheck
npm test
npm run build          # static export in out/
npm start              # frontend and same-origin account API
npm run test:e2e       # uses the production build
npm run test:scale     # reconciliation near the supported row limit
npm audit
```

End-to-end tests use installed Google Chrome, or `npx playwright install chromium` with `E2E_BROWSER_CHANNEL=chromium`. They start an independent Node service on port 4173.

Under `_src/`, `src/domain/` and `src/session/` are the original reconciliation engine and in-memory state. `src/vault/` provides encrypted local storage. `src/professional/` is local reporting/readiness. `src/account/` is the browser account boundary. `server/` and `migrations/` are exclusively for account, subscription and operational metadata.

## Deploy

**Free on DevHub:** import the repository with the default Root Directory (`.`). DevHub serves the committed [`site/`](site/) without installing dependencies or building on the host. After changing frontend or build inputs, run `npm run build:devhub` and `npm run check:devhub` from `_src/`, then commit the regenerated files. `npm run test:e2e:devhub` uses Python 3 to serve that package directly.

**Professional:** build and run the Node service from [`_src/`](_src/) in a separate project. It binds to `0.0.0.0` by default and uses `PORT` (default 3000). Set runtime values from [`.env.example`](_src/.env.example) in DevHub. `npm start` does not load `.env`; to use that file locally, run `node --env-file=.env scripts/serve.mjs` from `_src/`. Use explicit `npm run db:check`, `npm run db:migrate`, and `npm run db:status` to manage the account database.

- [Autheo DevHub deployment and promotion](docs/DEVHUB_DEPLOYMENT.md)
- [Shadw staging and rollback runbook](docs/SHADW_DEPLOYMENT.md)
- [PostgreSQL connection, migrations and rollback](docs/DATABASE_SETUP.md)
- [Account data model](docs/ACCOUNT_DATA_MODEL.md) and [optional Cursor PostgreSQL diagnostics](docs/POSTGRES_MCP_SETUP.md)
- [Clerk identity](docs/CLERK_SETUP.md) and [Stripe test/live setup](docs/STRIPE_SETUP.md)
- [Phase 1 acceptance and release gates](docs/PHASE1_ACCEPTANCE.md)
- [Phase 1 database acceptance](docs/PHASE1_DATABASE_ACCEPTANCE.md)
