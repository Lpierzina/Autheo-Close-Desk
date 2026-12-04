# Close Desk account data model

Clerk owns identity, Stripe owns billing, and PostgreSQL stores the account linkage, preferences, entitlements, and operational state needed by Close Desk. Browser workspaces and encrypted vaults are outside this model; signing in does not sync deals.

| PostgreSQL data | Meaning and source |
|---|---|
| `users.id`, `clerk_user_id` | Internal UUID and stable Clerk subject. Never join or authorize by email address. |
| `users.account_status`, `clerk_deleted_at` | Application account state and deletion tombstone. Deleted subjects remain blocked permanently, including on delayed deliveries and otherwise valid old sessions. |
| `users.primary_email`, `email_verified`, `first_name`, `last_name` | Minimal display profile supplied by Clerk. The verification flag refers only to the primary email; the safe default for an unsynced or deleted user is false. It is not consent or evidence of a current session. |
| `users.clerk_created_at`, `clerk_updated_at`, `profile_synced_at` | Clerk account creation, the provider’s source revision for accepted profile data, and the time Close Desk stored that snapshot, respectively. Webhook delivery time is not the profile version. |
| `users.first_app_auth_at`, `last_app_auth_at`, `last_activity_at` | First and most recent successful account-session observations via `/api/me`, and the most recent authenticated app API activity, respectively. These are not exact Clerk sign-in or sign-out timestamps and do not count logins; activity outside Close Desk is not reflected here. Missing historical observations remain unknown. |
| `users.clerk_last_sign_in_at` | Last sign-in value reported on the Clerk profile, if available. Separate from Close Desk application activity and not a complete sign-in log. |
| `user_preferences` | Existing theme settings, nullable company name, job title, account type, and optional tokenization interest. Fields are account metadata, not places to enter deal names or investor information. Optional consent fields reserve storage only; this phase does not solicit consent, send marketing emails, or infer opt-in from registration, verification, billing, or product interest. |
| `subscriptions`, `entitlements` | Stripe linkage and subscription state plus server-derived access grants. A redirect, profile update, or diagnostic count does not grant paid tools. Existing verified-session and entitlement checks still apply. |
| `webhook_events`, `audit_events` | Deduplication, processing state and operational event types. Do not retain raw provider requests or financial workspace information. |

Signed `user.created` and `user.updated` deliveries trigger a fetch of the current Clerk profile and converge on the latest accepted provider source revision even if notifications arrive out of order. A verified app request can also refresh the profile and establish the account linkage before the webhook arrives; it does not guess when the Clerk account was created. `user.deleted` takes precedence over profile refreshes. The app redacts synced identity data, removes preferences and entitlements, unlinks audit rows, and finishes Stripe cleanup when applicable. It retains a subject tombstone to prevent recreation. Provider and backup retention are separate; device vaults and exports are not remotely erased.

## Diagnostics

`close_desk_diagnostics` exposes only these aggregate views to the dedicated diagnostic login:

- `account_summary`: account, verification, application activity, Free/Professional and tokenization interest counts.
- `registrations_daily`: counts by UTC date, using Clerk creation when known and local account creation as a fallback. It is not a historical ledger and counts can change after synchronization or deletion.
- `subscription_summary`: counts by plan and subscription status. These counts describe subscriptions, not the current access decision of the API.

These are operational signals, not billing totals, login counts, or marketing segments. They must not expose a subject, email, name, preference text, provider reference, or workspace record. See [security and privacy](SECURITY_AND_PRIVACY.md) and [database acceptance](PHASE1_DATABASE_ACCEPTANCE.md).
