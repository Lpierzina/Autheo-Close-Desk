import { audit, beginEvent, finishEvent, getSubscription, lockAccount, transaction } from "./api-accounts.mjs";
import { ApiError } from "./api-http.mjs";

const PLAN = "professional";
const FEATURE = "deal_limit";
export const FREE_DEAL_LIMIT = 1;
export const PROFESSIONAL_DEAL_LIMIT = 10;
const TERMINAL = new Set(["canceled", "incomplete_expired"]);
const SUBSCRIPTION_EVENTS = new Set([
  "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted",
  "customer.subscription.paused", "customer.subscription.resumed",
  "customer.subscription.pending_update_applied", "customer.subscription.pending_update_expired",
]);
const CHECKOUT_EVENTS = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);
const INVOICE_EVENTS = new Set(["invoice.paid", "invoice.payment_failed"]);

function iso(value) {
  return value == null ? null : new Date(value).toISOString();
}

function fromUnix(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds >= 8.64e12) return null;
  return new Date(seconds * 1000);
}

export async function readEntitlements(db, accountId) {
  const { rows } = await db.query(
    `SELECT e.feature_limit, e.valid_until
     FROM public.entitlements e JOIN public.users u ON e.user_id = u.id
     WHERE e.user_id = $1 AND u.account_status = 'active' AND u.email_verified AND e.feature_identifier = $2
       AND e.plan_identifier = $3 AND e.entitlement_status = 'active'
       AND e.valid_from <= now() AND e.valid_until > now()`,
    [accountId, FEATURE, PLAN],
  );
  const entitlement = rows[0];
  if (!entitlement || !Number.isSafeInteger(entitlement.feature_limit) || entitlement.feature_limit <= 0) {
    return freeEntitlements();
  }
  return { professional: true, dealLimit: entitlement.feature_limit, validUntil: iso(entitlement.valid_until) };
}

export function freeEntitlements() {
  return { professional: false, dealLimit: FREE_DEAL_LIMIT, validUntil: null };
}

export async function readSubscription(pool, accountId) {
  const row = await getSubscription(pool, accountId);
  return {
    status: row?.billing_provider_subscription_id ? row.subscription_status : null,
    plan: row?.billing_provider_subscription_id ? row.plan_identifier : null,
    activatedAt: iso(row?.activated_at),
    currentPeriodStart: iso(row?.current_billing_period_start),
    currentPeriodEnd: iso(row?.current_billing_period_end),
    cancelAtPeriodEnd: row?.cancel_at_period_end ?? false,
  };
}

function stripeUrl(value, hostname) {
  let url;
  try {
    if (typeof value === "string") url = new URL(value);
  } catch {
    // Both an absent URL and a malformed URL are treated as unavailable.
  }
  if (!url || url.protocol !== "https:" || url.host !== hostname || url.username || url.password) {
    throw new ApiError(502, "billing_url_unavailable");
  }
  return { url: value };
}

async function provisionCustomer(pool, stripe, accountId) {
  return transaction(pool, async (db) => {
    await lockAccount(db, accountId, true);
    if (await getSubscription(db, accountId)) return;
    const customer = await stripe.customers.create({
      metadata: { close_desk_account: accountId },
    }, { idempotencyKey: `close-desk-customer-${accountId}` });
    await db.query(
      `INSERT INTO public.subscriptions (user_id, billing_provider_customer_id, plan_identifier, subscription_status)
       VALUES ($1, $2, $3, 'none')`,
      [accountId, customer.id, PLAN],
    );
  });
}

async function currentSubscriptions(stripe, customer) {
  const result = await stripe.subscriptions.list({ customer, status: "all", limit: 100 }).autoPagingToArray({ limit: 101 });
  if (result.length > 100) throw new ApiError(503, "billing_history_limit");
  return result;
}

export async function startCheckout(pool, stripe, config, accountId) {
  await provisionCustomer(pool, stripe, accountId);
  return transaction(pool, async (db) => {
    await lockAccount(db, accountId, true);
    const { billing_provider_customer_id: customer } = await getSubscription(db, accountId);
    // Read open sessions first: if one completes between these reads, the
    // subscription check still sees the resulting subscription.
    const open = await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 });
    const previous = !open.data.length && !open.has_more
      ? (await stripe.checkout.sessions.list({ customer, limit: 1 })).data[0]
      : undefined;
    const subscriptions = await currentSubscriptions(stripe, customer);
    if (subscriptions.some((subscription) => !TERMINAL.has(subscription.status))) {
      throw new ApiError(409, "subscription_already_exists");
    }

    // The account row lock makes this check/create atomic across app instances.
    // Reuse a still-open session, including after an ambiguous response.
    if (open.data.length || open.has_more) {
      const session = open.data[0];
      if (open.has_more || open.data.length !== 1 || session.mode !== "subscription" ||
          session.metadata?.close_desk_account !== accountId || session.metadata?.close_desk_price !== config.stripePriceId) {
        throw new ApiError(409, "checkout_already_exists");
      }
      return stripeUrl(session.url, "checkout.stripe.com");
    }

    // Keep retries of a create that Stripe accepted (but did not return to us)
    // on the same Stripe idempotency key. A closed session advances the key.
    if (previous?.status === "open") throw new ApiError(409, "checkout_already_exists");
    const price = await stripe.prices.retrieve(config.stripePriceId);
    if (!price.active || price.livemode !== config.liveMode || price.type !== "recurring" ||
        price.currency !== "usd" || price.unit_amount !== 9900 || price.recurring?.interval !== "month" ||
        price.recurring.interval_count !== 1 || price.recurring.usage_type !== "licensed") {
      throw new ApiError(503, "billing_price_unavailable");
    }
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer,
      payment_method_types: ["card"],
      line_items: [{ price: config.stripePriceId, quantity: 1 }],
      success_url: `${config.appOrigin}/account/?billing=success`,
      cancel_url: `${config.appOrigin}/account/?billing=cancel`,
      metadata: { close_desk_account: accountId, close_desk_price: config.stripePriceId },
    }, { idempotencyKey: `close-desk-checkout-${accountId}-${config.stripePriceId}-${previous?.id ?? "first"}` });
    return stripeUrl(session.url, "checkout.stripe.com");
  });
}

export async function startPortal(pool, stripe, config, accountId) {
  return transaction(pool, async (db) => {
    await lockAccount(db, accountId, true);
    const row = await getSubscription(db, accountId);
    if (!row) throw new ApiError(409, "billing_customer_unavailable");
    const session = await stripe.billingPortal.sessions.create({
      customer: row.billing_provider_customer_id,
      return_url: `${config.appOrigin}/account/`,
    });
    return stripeUrl(session.url, "billing.stripe.com");
  });
}

function relevantPeriod(subscription, priceId) {
  const item = subscription.items?.data?.find((value) => value.price?.id === priceId);
  if (!item) return null;
  return {
    start: fromUnix(item.current_period_start ?? subscription.current_period_start),
    end: fromUnix(item.current_period_end ?? subscription.current_period_end),
  };
}

export function projectSubscriptions(subscriptions, priceId, now = Date.now()) {
  const matches = subscriptions
    .map((subscription) => ({ subscription, period: relevantPeriod(subscription, priceId) }))
    .filter(({ period }) => period !== null);
  matches.sort((a, b) => {
    const rank = ({ subscription }) =>
      subscription.status === "active" ? 2 : TERMINAL.has(subscription.status) ? 0 : 1;
    return rank(b) - rank(a) || b.subscription.created - a.subscription.created ||
      b.subscription.id.localeCompare(a.subscription.id);
  });
  const selected = matches[0];
  if (!selected) return { id: null, status: "none", periodStart: null, periodEnd: null, cancelAtPeriodEnd: false, validUntil: null };
  const { subscription, period } = selected;
  const cancelAt = fromUnix(subscription.cancel_at);
  const deadline = period.end && cancelAt && cancelAt < period.end ? cancelAt : period.end;
  return {
    id: subscription.id,
    status: subscription.status,
    periodStart: period.start,
    periodEnd: period.end,
    cancelAtPeriodEnd: subscription.cancel_at_period_end === true || cancelAt !== null,
    validUntil: subscription.status === "active" && deadline?.getTime() > now ? deadline : null,
  };
}

export async function reconcileStripeEvent(pool, stripe, config, event) {
  if (event.livemode !== config.liveMode) throw new ApiError(400, "invalid_event_mode");
  if (!SUBSCRIPTION_EVENTS.has(event.type) && !CHECKOUT_EVENTS.has(event.type) && !INVOICE_EVENTS.has(event.type)) return;
  const object = event.data?.object;
  if (CHECKOUT_EVENTS.has(event.type) && object?.mode !== "subscription") return;
  const customer = typeof object?.customer === "string" ? object.customer : object?.customer?.id;
  if (typeof customer !== "string" || !/^cus_[a-zA-Z0-9]+$/.test(customer)) return;

  await transaction(pool, async (db) => {
    if (!await beginEvent(db, "stripe", event.id, event.type)) return;
    // Resolve only the server-bound customer. Neither metadata nor any user or
    // subscription ID from the incoming event chooses the account or plan.
    const binding = (await db.query(
      `SELECT u.id, u.account_status FROM public.subscriptions s JOIN public.users u ON s.user_id = u.id
       WHERE s.billing_provider_customer_id = $1 FOR UPDATE OF u`,
      [customer],
    )).rows[0];
    if (binding?.account_status === "active") {
      const current = await currentSubscriptions(stripe, customer);
      const plan = projectSubscriptions(current, config.stripePriceId);
      const previous = await getSubscription(db, binding.id);
      const previousAccess = await readEntitlements(db, binding.id);
      await db.query(
        `UPDATE public.subscriptions SET billing_provider_subscription_id = $2, subscription_status = $3,
           current_billing_period_end = $4, cancel_at_period_end = $5, current_billing_period_start = $6,
           activated_at = CASE
             WHEN billing_provider_subscription_id IS NOT DISTINCT FROM $2 AND activated_at IS NOT NULL THEN activated_at
             WHEN $3 = 'active' THEN now() END,
           updated_at = now()
         WHERE user_id = $1`,
        [binding.id, plan.id, plan.status, plan.periodEnd, plan.cancelAtPeriodEnd, plan.periodStart],
      );
      if (plan.validUntil) {
        await db.query(
          `INSERT INTO public.entitlements
             (user_id, plan_identifier, feature_identifier, feature_limit, entitlement_status, valid_until)
           VALUES ($1, $2, $3, $4, 'active', $5)
           ON CONFLICT (user_id, feature_identifier) DO UPDATE SET plan_identifier = EXCLUDED.plan_identifier,
             feature_limit = EXCLUDED.feature_limit, entitlement_status = 'active',
             valid_until = EXCLUDED.valid_until, updated_at = now()`,
          [binding.id, PLAN, FEATURE, PROFESSIONAL_DEAL_LIMIT, plan.validUntil],
        );
      } else {
        await db.query("DELETE FROM public.entitlements WHERE user_id = $1 AND feature_identifier = $2", [binding.id, FEATURE]);
      }
      if (previous.subscription_status !== plan.status || previous.cancel_at_period_end !== plan.cancelAtPeriodEnd) {
        await audit(db, binding.id, "billing", plan.status === "canceled" || plan.cancelAtPeriodEnd
          ? "subscription_cancelled" : plan.status === "active" ? "subscription_activated" : "subscription_status_changed");
      }
      if (iso(plan.validUntil) !== previousAccess.validUntil) await audit(db, binding.id, "billing", "entitlements_updated");
    }
    await finishEvent(db, "stripe", event.id);
  });
}
