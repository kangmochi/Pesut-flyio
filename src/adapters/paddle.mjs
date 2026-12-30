import { BillingAdapter } from "./base.mjs";

/**
 * Live Paddle Billing API adapter routed strictly through Fly.io's
 * zero-secret Custom API Sprites Connector (no API key stored on Sprite).
 */
export class PaddleAdapter extends BillingAdapter {
  constructor({ gatewayBaseUrl }) {
    super("paddle");
    this.gatewayBaseUrl = String(gatewayBaseUrl || "").replace(/\/+$/, "");
  }

  isConfigured() {
    return Boolean(this.gatewayBaseUrl);
  }

  async _request(path, { method = "GET", body = null } = {}) {
    if (!this.gatewayBaseUrl) {
      throw new Error("Paddle Sprites gateway URL is not configured or discovered.");
    }
    const url = `${this.gatewayBaseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const started = performance.now();
    const headers = {
      Accept: "application/json",
      "User-Agent": "Pesut-Agent/1.0",
    };
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(15000),
    };
    if (body !== null) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    const res = await fetch(url, init);
    const latencyMs = Math.round(performance.now() - started);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }

    return {
      ok: res.ok,
      status: res.status,
      latencyMs,
      requestId: json?.meta?.request_id || res.headers.get("request-id") || null,
      data: json,
      url,
      method,
    };
  }

  async _paginate(path, maxPages = 5) {
    const items = [];
    const telemetry = [];
    let nextPath = path;

    for (let page = 0; page < maxPages && nextPath; page++) {
      const resp = await this._request(nextPath);
      telemetry.push({
        endpoint: nextPath,
        method: "GET",
        status: resp.status,
        latencyMs: resp.latencyMs,
        requestId: resp.requestId,
        ok: resp.ok,
      });

      if (!resp.ok) {
        const msg = resp.data?.error?.detail || resp.data?.error?.code || `HTTP ${resp.status}`;
        throw new Error(`Paddle API ${nextPath} failed (${resp.status}): ${msg}`);
      }

      const pageItems = Array.isArray(resp.data?.data) ? resp.data.data : [];
      items.push(...pageItems);

      const hasMore = Boolean(resp.data?.meta?.pagination?.has_more);
      const nextUrl = resp.data?.meta?.pagination?.next;
      if (hasMore && nextUrl) {
        try {
          const parsed = new URL(nextUrl);
          nextPath = `${parsed.pathname}${parsed.search}`;
        } catch {
          nextPath = null;
        }
      } else {
        nextPath = null;
      }
    }

    return { items, telemetry };
  }

  async fetchSnapshot() {
    const [customersRes, subsRes, discountsRes, txnsRes] = await Promise.all([
      this._paginate("/customers?per_page=100"),
      this._paginate("/subscriptions?per_page=100&status=active,past_due,paused"),
      this._paginate("/discounts?per_page=100"),
      this._paginate("/transactions?status=completed&include=address&per_page=100"),
    ]);

    const telemetry = [
      ...customersRes.telemetry,
      ...subsRes.telemetry,
      ...discountsRes.telemetry,
      ...txnsRes.telemetry,
    ];

    const customerMap = new Map();
    const customers = customersRes.items.map((c) => {
      const normalized = {
        id: c.id,
        email: String(c.email || "").trim().toLowerCase(),
        rawEmail: c.email || "",
        name: c.name || c.email || c.id,
        status: c.status || "active",
        createdAt: c.created_at || null,
      };
      customerMap.set(c.id, normalized);
      return normalized;
    });

    const discountMap = new Map();
    const discounts = discountsRes.items.map((d) => {
      const normalized = {
        id: d.id,
        code: d.code || d.id,
        description: d.description || "",
        type: d.type || "percentage",
        amount: d.amount || "0",
        status: d.status || "active",
        expiresAt: d.expires_at || null,
        recur: Boolean(d.recur),
        maximumRecurringIntervals: d.maximum_recurring_intervals ?? null,
      };
      discountMap.set(d.id, normalized);
      return normalized;
    });

    const subscriptions = subsRes.items.map((s) => {
      const customer = customerMap.get(s.customer_id);
      const discountId = s.discount?.id || null;
      const discountObj = discountId ? discountMap.get(discountId) : null;
      const items = (s.items || []).map((item) => {
        const price = item.price || {};
        const unitAmountCents = Number(price.unit_price?.amount ?? 0);
        return {
          priceId: price.id || item.price_id || "unknown",
          productId: price.product_id || "unknown",
          priceName: price.name || price.description || price.id || "Plan",
          planKey: derivePlanKey(price),
          quantity: Number(item.quantity ?? 1),
          unitAmountCents,
          billingCycle: price.billing_cycle?.interval || s.billing_cycle?.interval || "month",
        };
      });

      return {
        id: s.id,
        customerId: s.customer_id,
        customerEmail: customer?.email || "",
        customerName: customer?.name || s.customer_id,
        status: s.status,
        createdAt: s.created_at || null,
        updatedAt: s.updated_at || null,
        nextBilledAt: s.next_billed_at || null,
        pastDueSince:
          s.status === "past_due"
            ? s.current_billing_period?.starts_at || s.updated_at || s.created_at
            : null,
        currencyCode: (s.currency_code || "USD").toUpperCase(),
        discountId,
        discountCode: discountObj?.code || discountId || null,
        discountStatus: discountObj?.status || null,
        discountExpiresAt: discountObj?.expiresAt || s.discount?.ends_at || null,
        discountType: discountObj?.type || null,
        discountAmount: discountObj?.amount || null,
        items,
      };
    });

    const completedTransactions = txnsRes.items.map((t) => {
      const totals = t.details?.totals || {};
      const countryCode =
        t.address?.country_code ||
        t.checkout?.address?.country_code ||
        "UNKNOWN";

      const taxRates = (t.details?.tax_rates_used || []).map((r) => ({
        taxRate: r.tax_rate || "0",
        totalCents: toNullableInt(r.totals?.total),
        taxCents: toNullableInt(r.totals?.tax),
      }));

      return {
        id: t.id,
        customerId: t.customer_id || null,
        customerEmail: customerMap.get(t.customer_id)?.email || "",
        subscriptionId: t.subscription_id || null,
        status: t.status,
        billedAt: t.billed_at || t.created_at || null,
        currencyCode: (totals.currency_code || t.currency_code || "USD").toUpperCase(),
        countryCode: String(countryCode).toUpperCase(),
        subtotalCents: toNullableInt(totals.subtotal) ?? 0,
        discountCents: toNullableInt(totals.discount) ?? 0,
        taxCents: toNullableInt(totals.tax) ?? 0,
        totalCents: toNullableInt(totals.total) ?? 0,
        feeCents: toNullableInt(totals.fee),
        earningsCents: toNullableInt(totals.earnings),
        taxRates,
      };
    });

    return {
      provider: "paddle",
      environment: this.gatewayBaseUrl.includes("sandbox") ? "sandbox" : "paddle-gateway",
      fetchedAt: new Date().toISOString(),
      customers,
      subscriptions,
      discounts,
      completedTransactions,
      telemetry,
    };
  }

  /**
   * Calls Paddle's API root or auth introspection endpoint to inspect granted permissions.
   * Paddle returns `caller.permissions` on root/error/introspection responses for scoped keys.
   */
  async introspectPermissions() {
    // Check both `/` (API root caller metadata) and `/transactions?per_page=1`
    const [rootResp, txProbe] = await Promise.all([
      this._request("/"),
      this._request("/transactions?per_page=1&include=address"),
    ]);

    const permissions =
      rootResp.data?.caller?.permissions ||
      rootResp.data?.data?.permissions ||
      null;

    const writePermissions = Array.isArray(permissions)
      ? permissions.filter((p) => String(p).endsWith(".write"))
      : [];

    return {
      endpoint: "/",
      status: rootResp.status,
      latencyMs: rootResp.latencyMs,
      requestId: rootResp.requestId || txProbe.requestId,
      permissions,
      writePermissions,
      isStrictlyReadOnly: Array.isArray(permissions) ? writePermissions.length === 0 : null,
      readProbe: {
        endpoint: "/transactions?per_page=1&include=address",
        status: txProbe.status,
        ok: txProbe.ok,
        latencyMs: txProbe.latencyMs,
        requestId: txProbe.requestId,
      },
    };
  }

  /**
   * Live security proof: attempts a mutation (POST /adjustments) through the
   * read-only Sprites gateway connector and verifies Paddle rejects it with HTTP 403.
   */
  async probeBlockedWrite() {
    const [readResp, writeResp] = await Promise.all([
      this._request("/transactions?per_page=1"),
      this._request("/adjustments", {
        method: "POST",
        body: {
          action: "refund",
          transaction_id: "txn_01pesutreadonlyprobe000000",
          reason: "Pesut automated read-only boundary proof (expected 403 Forbidden)",
          type: "full",
        },
      }),
    ]);

    return {
      verifiedAt: new Date().toISOString(),
      readCheck: {
        method: "GET",
        endpoint: "/transactions?per_page=1",
        status: readResp.status,
        ok: readResp.ok,
        latencyMs: readResp.latencyMs,
        requestId: readResp.requestId,
      },
      writeBlockCheck: {
        method: "POST",
        endpoint: "/adjustments",
        status: writeResp.status,
        blocked: writeResp.status === 403,
        errorCode: writeResp.data?.error?.code || null,
        errorDetail: writeResp.data?.error?.detail || null,
        latencyMs: writeResp.latencyMs,
        requestId: writeResp.requestId,
      },
      passed: readResp.status === 200 && writeResp.status === 403,
    };
  }
}

function toNullableInt(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function derivePlanKey(price) {
  const customKey = price.custom_data?.plan_key;
  if (customKey) return String(customKey).toLowerCase();
  const raw = String(price.name || price.description || "").toLowerCase();
  if (raw.includes("team")) return "team_monthly";
  if (raw.includes("pro")) return "pro_monthly";
  return raw.replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "unknown_plan";
}
