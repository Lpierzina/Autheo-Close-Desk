ALTER TABLE public.users
  ADD COLUMN primary_email text,
  ADD COLUMN email_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN first_name text,
  ADD COLUMN last_name text,
  ADD COLUMN clerk_created_at timestamptz,
  ADD COLUMN clerk_updated_at timestamptz,
  ADD COLUMN clerk_last_sign_in_at timestamptz,
  ADD COLUMN profile_synced_at timestamptz,
  ADD COLUMN first_app_auth_at timestamptz,
  ADD COLUMN last_app_auth_at timestamptz,
  ADD COLUMN last_activity_at timestamptz,
  ADD COLUMN clerk_deleted_at timestamptz,
  ADD CONSTRAINT users_account_status_check CHECK (account_status IN ('active', 'disabled', 'deleted')),
  ADD CONSTRAINT users_verified_email_check CHECK (NOT email_verified OR primary_email IS NOT NULL),
  ADD CONSTRAINT users_app_auth_order_check CHECK (first_app_auth_at <= last_app_auth_at);

UPDATE public.users SET clerk_deleted_at = updated_at WHERE account_status = 'deleted';

ALTER TABLE public.user_preferences
  ADD COLUMN company_name text CHECK (char_length(company_name) BETWEEN 1 AND 120),
  ADD COLUMN job_title text CHECK (char_length(job_title) BETWEEN 1 AND 120),
  ADD COLUMN account_type text CHECK (account_type IN (
    'real_estate_sponsor', 'investor_operations', 'fund_administrator',
    'capital_partner', 'asset_manager', 'other'
  )),
  ADD COLUMN tokenization_inquiry_at timestamptz,
  ADD COLUMN marketing_consent boolean NOT NULL DEFAULT false,
  ADD COLUMN marketing_consented_at timestamptz,
  ADD COLUMN marketing_withdrawn_at timestamptz,
  ADD COLUMN marketing_policy_version text,
  ADD CONSTRAINT user_preferences_marketing_consent_check CHECK (
    (marketing_consented_at IS NULL AND marketing_policy_version IS NULL
      AND NOT marketing_consent AND marketing_withdrawn_at IS NULL)
    OR (marketing_consented_at IS NOT NULL AND COALESCE(char_length(marketing_policy_version), 0) > 0
      AND ((marketing_consent AND marketing_withdrawn_at IS NULL)
        OR (NOT marketing_consent AND marketing_withdrawn_at IS NOT NULL
          AND marketing_withdrawn_at >= marketing_consented_at)))
  );

ALTER TABLE public.subscriptions
  ADD COLUMN activated_at timestamptz,
  ADD COLUMN current_billing_period_start timestamptz;

CREATE INDEX users_active_activity_idx ON public.users (last_activity_at) WHERE account_status = 'active';
CREATE INDEX users_registration_idx ON public.users ((COALESCE(clerk_created_at, created_at)))
  WHERE account_status <> 'deleted';

CREATE SCHEMA close_desk_diagnostics;
REVOKE ALL ON SCHEMA close_desk_diagnostics FROM PUBLIC;

CREATE VIEW close_desk_diagnostics.account_summary AS
WITH accounts AS (
  SELECT u.account_status, u.email_verified, u.last_activity_at,
         COALESCE(u.clerk_created_at, u.created_at) AS registered_at,
         p.tokenization_inquiry_at IS NOT NULL AS inquired,
         EXISTS (
           SELECT FROM public.entitlements e
           WHERE e.user_id = u.id AND e.plan_identifier = 'professional'
             AND e.feature_identifier = 'deal_limit' AND e.feature_limit > 0
             AND e.entitlement_status = 'active'
             AND e.valid_from <= now() AND e.valid_until > now()
         ) AND u.email_verified AS professional_access
  FROM public.users u LEFT JOIN public.user_preferences p ON p.user_id = u.id
  WHERE u.account_status <> 'deleted'
)
SELECT count(*) AS registered_accounts,
       count(*) FILTER (WHERE registered_at > now() - interval '30 days') AS new_accounts_30d,
       count(*) FILTER (WHERE email_verified) AS verified_accounts,
       count(*) FILTER (WHERE account_status = 'active' AND last_activity_at > now() - interval '30 days') AS active_accounts_30d,
       count(*) FILTER (WHERE account_status = 'active' AND NOT professional_access) AS free_accounts,
       count(*) FILTER (WHERE account_status = 'active' AND professional_access) AS professional_accounts,
       count(*) FILTER (WHERE inquired) AS tokenization_inquiries
FROM accounts;

CREATE VIEW close_desk_diagnostics.registrations_daily AS
SELECT (COALESCE(clerk_created_at, created_at) AT TIME ZONE 'UTC')::date AS registration_day,
       count(*) AS registered_accounts
FROM public.users WHERE account_status <> 'deleted'
GROUP BY 1;

CREATE VIEW close_desk_diagnostics.subscription_summary AS
SELECT s.plan_identifier, s.subscription_status, count(*) AS subscriptions
FROM public.subscriptions s JOIN public.users u ON u.id = s.user_id
WHERE u.account_status <> 'deleted' AND s.billing_provider_subscription_id IS NOT NULL
GROUP BY s.plan_identifier, s.subscription_status;
