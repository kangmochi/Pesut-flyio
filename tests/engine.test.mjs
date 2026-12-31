import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { runPesutAudit, isValidRunSchema } from "../src/agent/engine.mjs";
import { buildEvidencePack } from "../src/agent/pack.mjs";
import { AgentStore } from "../src/agent/store.mjs";
import { runZeroSecretAudit, summarizeLatency } from "../src/agent/proof.mjs";
import { PaddleAdapter } from "../src/adapters/paddle.mjs";
import { BoxClient } from "../src/box/client.mjs";

const SAMPLE_POLICY = {
  currency: "USD",
  max_past_due_days: 7,
  plans: {
    pro_monthly: { label: "Pro Monthly", expected_amount_cents: 4900 },
    team_monthly: { label: "Team Monthly", expected_amount_cents: 9900 },
  },
  expired_discounts: ["PROMO50_2025"],
};

const SAMPLE_SNAPSHOT = {
  provider: "paddle",
  environment: "sandbox",
  customers: [
    { id: "ctm_alice_1", email: "alice@acme-demo.test", name: "Alice Chen" },
    { id: "ctm_alice_2", email: "alice@acme-demo.test", name: "Alice Chen" },
    { id: "ctm_bob", email: "bob@beta-demo.test", name: "Bob Mueller" },
    { id: "ctm_carol", email: "carol@gamma-demo.test", name: "Carol Davies" },
    { id: "ctm_eve", email: "eve@epsilon-demo.test", name: "Eve Tan" },
  ],
  subscriptions: [
    {
      id: "sub_alice_1",
      customerId: "ctm_alice_1",
      customerEmail: "alice@acme-demo.test",
      customerName: "Alice Chen",
      status: "active",
      currencyCode: "USD",
      items: [{ priceId: "pri_pro", planKey: "pro_monthly", priceName: "Pro Monthly", quantity: 1, unitAmountCents: 4900 }],
    },
    {
      id: "sub_alice_2",
      customerId: "ctm_alice_2",
      customerEmail: "alice@acme-demo.test",
      customerName: "Alice Chen",
      status: "active",
      currencyCode: "USD",
      items: [{ priceId: "pri_pro", planKey: "pro_monthly", priceName: "Pro Monthly", quantity: 1, unitAmountCents: 4900 }],
    },
    {
      id: "sub_bob",
      customerId: "ctm_bob",
      customerEmail: "bob@beta-demo.test",
      customerName: "Bob Mueller",
      status: "active",
      currencyCode: "USD",
      discountId: "dsc_promo50",
      discountCode: "PROMO50_2025",
      discountType: "percentage",
      discountAmount: "50",
      items: [{ priceId: "pri_team", planKey: "team_monthly", priceName: "Team Monthly", quantity: 1, unitAmountCents: 9900 }],
    },
    {
      id: "sub_carol",
      customerId: "ctm_carol",
      customerEmail: "carol@gamma-demo.test",
      customerName: "Carol Davies",
      status: "past_due",
      pastDueSince: "2026-12-18T00:00:00Z",
      currencyCode: "USD",
      items: [{ priceId: "pri_team", planKey: "team_monthly", priceName: "Team Monthly", quantity: 1, unitAmountCents: 9900 }],
    },
    {
      id: "sub_eve_1",
      customerId: "ctm_eve",
      customerEmail: "eve@epsilon-demo.test",
      customerName: "Eve Tan",
      status: "active",
      currencyCode: "USD",
      items: [{ priceId: "pri_pro", planKey: "pro_monthly", priceName: "Pro Monthly", quantity: 1, unitAmountCents: 4900 }],
    },
    {
      id: "sub_eve_2",
      customerId: "ctm_eve",
      customerEmail: "eve@epsilon-demo.test",
      customerName: "Eve Tan",
      status: "active",
      currencyCode: "USD",
      items: [{ priceId: "pri_pro", planKey: "pro_monthly", priceName: "Pro Monthly", quantity: 1, unitAmountCents: 4900 }],
    },
  ],
  completedTransactions: [
    { id: "txn_1", countryCode: "US", currencyCode: "USD", subtotalCents: 4900, taxCents: 441, feeCents: 317, earningsCents: 4583, taxRates: [{ taxRate: "0.09" }] },
    { id: "txn_2", countryCode: "DE", currencyCode: "USD", subtotalCents: 9900, taxCents: 1881, feeCents: 639, earningsCents: 9261, taxRates: [{ taxRate: "0.19" }] },
    { id: "txn_3", countryCode: "GB", currencyCode: "USD", subtotalCents: 9900, taxCents: 1980, feeCents: 644, earningsCents: 9256, taxRates: [{ taxRate: "0.20" }] },
    { id: "txn_4", countryCode: "SG", currencyCode: "USD", subtotalCents: 4900, taxCents: 441, feeCents: 317, earningsCents: 4583, taxRates: [{ taxRate: "0.09" }] },
  ],
};

test("Pesut detects all 3 deterministic billing rules + global tax/net-earnings per country", () => {
  const run = runPesutAudit({
    snapshot: SAMPLE_SNAPSHOT,
    policy: SAMPLE_POLICY,
    policyMeta: { fileName: "pricing-policy.json", sha256: "abc123" },
    now: new Date("2026-12-31T00:00:00Z"),
  });

  // 4 findings: Alice dup, Eve dup, Bob stuck discount, Carol past_due > 7d
  assert.equal(run.summary.escalatedCount, 4);
  assert.equal(run.summary.suppressedCount, 0);
  assert.equal(run.summary.countriesObserved, 4);
  assert.equal(run.summary.totalGrossCents, 29600);
  assert.equal(run.summary.totalTaxCents, 4743);
  assert.equal(run.summary.totalFeeCents, 1917);
  assert.equal(run.summary.totalNetEarningsCents, 27683);

  const ruleIds = new Set(run.findings.map((f) => f.ruleId));
  assert.ok(ruleIds.has("RULE_DUP_SUB"));
  assert.ok(ruleIds.has("RULE_STUCK_DISCOUNT"));
  assert.ok(ruleIds.has("RULE_PAST_DUE"));
});

test("Persistent Learning: approving Eve exception auto-suppresses on next run", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pesut-test-"));
  const store = new AgentStore(tmpDir);
  await store.init();

  const run1 = runPesutAudit({
    snapshot: SAMPLE_SNAPSHOT,
    policy: SAMPLE_POLICY,
    policyMeta: { fileName: "pricing-policy.json", sha256: "abc123" },
    now: new Date("2026-12-31T00:00:00Z"),
  });
  store.saveAuditRun(run1);

  const eveFinding = run1.findings.find((f) => f.customerEmail === "eve@epsilon-demo.test");
  assert.ok(eveFinding);
  assert.equal(eveFinding.triageDecision, "ESCALATE TO OWNER");

  store.upsertException({
    fingerprint: eveFinding.fingerprint,
    ruleId: eveFinding.ruleId,
    customerEmail: eveFinding.customerEmail,
    reason: "Eve intentionally purchased 2 seats for design team",
  });

  const run2 = runPesutAudit({
    snapshot: SAMPLE_SNAPSHOT,
    policy: SAMPLE_POLICY,
    policyMeta: { fileName: "pricing-policy.json", sha256: "abc123" },
    previousRun: store.getLatestRun(),
    exceptionMap: store.getExceptionMap(),
    now: new Date("2026-12-31T01:00:00Z"),
  });

  assert.equal(run2.summary.escalatedCount, 3);
  assert.equal(run2.summary.suppressedCount, 1);
  const eve2 = run2.findings.find((f) => f.customerEmail === "eve@epsilon-demo.test");
  assert.equal(eve2.triageDecision, "AUTO-SUPPRESSED");
  assert.equal(eve2.deltaStatus, "SUPPRESSED");

  // Evidence pack builds all 3 files cleanly
  const files = buildEvidencePack(run2);
  assert.equal(files.length, 3);
  assert.deepEqual(
    files.map((f) => f.fileName),
    ["audit-report.md", "findings.csv", "evidence.json"]
  );
  assert.ok(files[0].content.includes("Global Digital Tax"));
  assert.ok(files[0].content.includes("AUTO-SUPPRESSED") || files[0].content.includes("Auto-Suppressed"));

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Zero-Secret Audit passes on Pesut source repository including public/", () => {
  const sec = runZeroSecretAudit(process.cwd(), { NODE_ENV: "test", PORT: "8080" });
  assert.equal(sec.passed, true, `Unexpected secret hits: ${JSON.stringify(sec)}`);
  assert.ok(sec.filesScanned >= 18, `Expected public/ files included in scan, got ${sec.filesScanned}`);
});

test("Telemetry latency classifies Box /upload/files/content separately from Paddle", () => {
  const stats = summarizeLatency([
    { source: "paddle", endpoint: "/transactions?per_page=100", latencyMs: 120, ok: true },
    { endpoint: "/customers?per_page=100", latencyMs: 100, ok: true },
    { endpoint: "/2.0/folders/0/items", latencyMs: 180, ok: true },
    { endpoint: "/upload/files/content", latencyMs: 810, ok: true },
    { source: "box", endpoint: "/upload/files/content", latencyMs: 750, ok: true },
  ]);
  assert.equal(stats.paddle.count, 2);
  assert.equal(stats.paddle.p95Ms, 120);
  assert.equal(stats.box.count, 3);
  assert.equal(stats.box.p95Ms, 810);
});

test("Accounting invariant with discounts & CSV formula injection neutralization", () => {
  const discountedSnap = {
    ...SAMPLE_SNAPSHOT,
    completedTransactions: [
      {
        id: "txn_disc",
        countryCode: "DE",
        currencyCode: "USD",
        subtotalCents: 8319,
        discountCents: 4160,
        taxCents: 791,
        totalCents: 4950,
        feeCents: 298,
        earningsCents: 3861,
        taxRates: [{ taxRate: "0.19" }],
      },
    ],
  };
  const run = runPesutAudit({
    snapshot: discountedSnap,
    policy: SAMPLE_POLICY,
    policyMeta: { fileName: "pricing-policy.json", sha256: "abc123" },
    now: new Date("2026-12-31T00:00:00Z"),
  });
  assert.equal(run.summary.totalGrossCents, 8319);
  assert.equal(run.summary.totalDiscountCents, 4160);
  assert.equal(run.summary.totalTaxCents, 791);
  assert.equal(run.summary.totalBilledCents, 4950);
  assert.equal(run.summary.totalGrossCents - run.summary.totalDiscountCents + run.summary.totalTaxCents, run.summary.totalBilledCents);
  assert.equal(run.taxByCountry[0].effectiveTaxRatePct, 19.02);

  // Inject formula-like title to ensure CSV output neutralizes it
  run.findings[0].title = "=CMD|' /C calc'!A0";
  const csv = buildEvidencePack(run).find((f) => f.fileName === "findings.csv").content;
  assert.ok(csv.includes("'=CMD|"), "Expected CSV formula cell to be neutralized with leading apostrophe");
  assert.ok(!csv.includes("_usd"), "CSV headers must be currency-neutral (F-03)");
});

test("F-01 / R-01: Pre-v2 and stale v2 (pre-68cf8fb) runs fail schema v3 validation and block pack generation", () => {
  const staleV1 = {
    runId: "run_old",
    summary: { totalGrossCents: 35359, totalTaxCents: 3251, totalNetEarningsCents: 29176 },
    taxByCountry: [{ countryCode: "DE", discountCents: 4160 }],
    findings: [],
  };
  const staleV2 = {
    schemaVersion: 2,
    runId: "run_20261231042554_98ca",
    summary: {
      totalGrossCents: 31199,
      totalDiscountCents: 0,
      totalTaxCents: 3251,
      totalBilledCents: 34450,
      totalNetEarningsCents: 29176,
    },
    taxByCountry: [{ countryCode: "DE", discountCents: 0 }],
    findings: [],
  };
  assert.equal(isValidRunSchema(staleV1), false);
  assert.equal(isValidRunSchema(staleV2), false);
  assert.throws(() => buildEvidencePack(staleV1), /stale or incomplete/i);
  assert.throws(() => buildEvidencePack(staleV2), /stale or incomplete/i);
});

test("F-02: Paddle adjusted_totals, credit, and grand_total are preserved (no overstated earnings)", async () => {
  const adapter = new PaddleAdapter({ gatewayBaseUrl: "http://mock.local" });
  adapter._request = async (p) => {
    if (p.startsWith("/transactions")) {
      return {
        ok: true,
        status: 200,
        latencyMs: 5,
        requestId: "req_adj",
        data: {
          data: [
            {
              id: "txn_paddle_doc_example",
              customer_id: "ctm_1",
              status: "completed",
              currency_code: "USD",
              address: { country_code: "US" },
              details: {
                totals: {
                  subtotal: "43549",
                  discount: "0",
                  tax: "0",
                  total: "43549",
                  credit: "30982",
                  grand_total: "12567",
                  fee: "5776",
                  earnings: "37773",
                  currency_code: "USD",
                },
                adjusted_totals: {
                  subtotal: "10892",
                  tax: "0",
                  total: "10892",
                  fee: "1444",
                  earnings: "9448",
                  currency_code: "USD",
                },
              },
            },
          ],
          meta: { pagination: { has_more: false } },
        },
      };
    }
    return { ok: true, status: 200, latencyMs: 5, requestId: "req_ok", data: { data: [], meta: { pagination: { has_more: false } } } };
  };

  const snap = await adapter.fetchSnapshot();
  assert.equal(snap.completedTransactions[0].hasAdjustments, true);
  assert.equal(snap.completedTransactions[0].originalTotals.grandTotalCents, 12567);
  assert.equal(snap.completedTransactions[0].originalTotals.creditCents, 30982);

  const run = runPesutAudit({
    snapshot: snap,
    policy: SAMPLE_POLICY,
    policyMeta: { fileName: "pricing-policy.json", sha256: "abc123" },
    now: new Date("2026-12-31T00:00:00Z"),
  });
  assert.equal(run.summary.adjustedTransactionsCount, 1);
  assert.equal(run.summary.totalBilledCents, 10892);
  assert.equal(run.summary.totalNetEarningsCents, 9448);

  // Unadjusted discounted transaction where Paddle still echoes adjusted_totals with identical total/earnings
  adapter._request = async (p) => {
    if (p.startsWith("/transactions")) {
      return {
        ok: true, status: 200, latencyMs: 5, requestId: "req_unadj",
        data: {
          data: [{
            id: "txn_de_disc", customer_id: "ctm_1", status: "completed", currency_code: "USD",
            address: { country_code: "DE" },
            details: {
              totals: { subtotal: "8319", discount: "4160", tax: "791", total: "4950", fee: "298", earnings: "3861", currency_code: "USD" },
              adjusted_totals: { subtotal: "4159", tax: "791", total: "4950", fee: "298", earnings: "3861", currency_code: "USD" },
            },
          }],
          meta: { pagination: { has_more: false } },
        },
      };
    }
    return { ok: true, status: 200, latencyMs: 5, requestId: "req_ok", data: { data: [], meta: { pagination: { has_more: false } } } };
  };
  const snap2 = await adapter.fetchSnapshot();
  assert.equal(snap2.completedTransactions[0].hasAdjustments, false);
  assert.equal(snap2.completedTransactions[0].subtotalCents, 8319);
  assert.equal(snap2.completedTransactions[0].discountCents, 4160);
});

test("F-03 / R-03: Mixed USD and EUR transactions use null top-level scalars (never zero) and preserve byCurrency", () => {
  const mixedSnap = {
    ...SAMPLE_SNAPSHOT,
    subscriptions: [],
    completedTransactions: [
      { id: "txn_usd", countryCode: "US", currencyCode: "USD", subtotalCents: 10000, discountCents: 0, taxCents: 0, totalCents: 10000, feeCents: 500, earningsCents: 9500 },
      { id: "txn_eur", countryCode: "US", currencyCode: "EUR", subtotalCents: 20000, discountCents: 0, taxCents: 0, totalCents: 20000, feeCents: 1000, earningsCents: 19000 },
    ],
  };
  const run = runPesutAudit({
    snapshot: mixedSnap,
    policy: SAMPLE_POLICY,
    policyMeta: { fileName: "pricing-policy.json", sha256: "abc123" },
    now: new Date("2026-12-31T00:00:00Z"),
  });
  assert.equal(isValidRunSchema(run), true);
  assert.equal(run.summary.mixedCurrencies, true);
  assert.equal(run.summary.currency, "MIXED");
  assert.equal(run.summary.totalGrossCents, null);
  assert.equal(run.summary.totalNetEarningsCents, null);
  assert.equal(run.summary.monthlyExposureCents, null);
  assert.equal(run.taxByCountry.length, 2);
  const usdBucket = run.summary.byCurrency.find((b) => b.currencyCode === "USD");
  const eurBucket = run.summary.byCurrency.find((b) => b.currencyCode === "EUR");
  assert.equal(usdBucket.totalGrossCents, 10000);
  assert.equal(eurBucket.totalGrossCents, 20000);
});

test("F-04: Annual interval, multi-quantity, and flat_per_seat discounts normalize monthly accurately", async () => {
  const adapter = new PaddleAdapter({ gatewayBaseUrl: "http://mock.local" });
  adapter._request = async (p) => {
    if (p.startsWith("/customers")) {
      return {
        ok: true, status: 200, latencyMs: 1, requestId: "r1",
        data: {
          data: [
            { id: "ctm_ann", email: "ann@demo.test", name: "Ann" },
            { id: "ctm_qty", email: "qty@demo.test", name: "Qty" },
            { id: "ctm_seat", email: "seat@demo.test", name: "Seat" },
          ],
          meta: { pagination: { has_more: false } },
        },
      };
    }
    if (p.startsWith("/discounts")) {
      return {
        ok: true, status: 200, latencyMs: 1, requestId: "r2",
        data: {
          data: [{ id: "dsc_seat5", code: "PROMO50_2025", type: "flat_per_seat", amount: "500", status: "active" }],
          meta: { pagination: { has_more: false } },
        },
      };
    }
    if (p.startsWith("/subscriptions")) {
      return {
        ok: true, status: 200, latencyMs: 1, requestId: "r3",
        data: {
          data: [
            // 2 active $1,200/yr Pro Annual -> $100/mo exposure, planKey=pro_annual (NO false price drift)
            {
              id: "sub_ann_1", customer_id: "ctm_ann", status: "active", currency_code: "USD",
              billing_cycle: { interval: "year", frequency: 1 },
              items: [{ quantity: 1, price: { id: "pri_pro_yr", name: "Pro Annual", unit_price: { amount: "120000" }, billing_cycle: { interval: "year", frequency: 1 } } }],
            },
            {
              id: "sub_ann_2", customer_id: "ctm_ann", status: "active", currency_code: "USD",
              billing_cycle: { interval: "year", frequency: 1 },
              items: [{ quantity: 1, price: { id: "pri_pro_yr", name: "Pro Annual", unit_price: { amount: "120000" }, billing_cycle: { interval: "year", frequency: 1 } } }],
            },
            // 2 active monthly $49 qty 3 -> 3 x $49 = $147/mo exposure
            {
              id: "sub_qty_1", customer_id: "ctm_qty", status: "active", currency_code: "USD",
              billing_cycle: { interval: "month", frequency: 1 },
              items: [{ quantity: 3, price: { id: "pri_pro_m", name: "Pro Monthly", unit_price: { amount: "4900" }, billing_cycle: { interval: "month", frequency: 1 } } }],
            },
            {
              id: "sub_qty_2", customer_id: "ctm_qty", status: "active", currency_code: "USD",
              billing_cycle: { interval: "month", frequency: 1 },
              items: [{ quantity: 3, price: { id: "pri_pro_m", name: "Pro Monthly", unit_price: { amount: "4900" }, billing_cycle: { interval: "month", frequency: 1 } } }],
            },
            // 4-seat monthly sub with expired flat_per_seat $5 discount -> $20/mo exposure
            {
              id: "sub_seat_1", customer_id: "ctm_seat", status: "active", currency_code: "USD",
              billing_cycle: { interval: "month", frequency: 1 },
              discount: { id: "dsc_seat5" },
              items: [{ quantity: 4, price: { id: "pri_pro_m", name: "Pro Monthly", unit_price: { amount: "4900" }, billing_cycle: { interval: "month", frequency: 1 } } }],
            },
          ],
          meta: { pagination: { has_more: false } },
        },
      };
    }
    return { ok: true, status: 200, latencyMs: 1, requestId: "r4", data: { data: [], meta: { pagination: { has_more: false } } } };
  };

  const snap = await adapter.fetchSnapshot();
  assert.equal(snap.subscriptions[0].items[0].planKey, "pro_annual");

  const run = runPesutAudit({
    snapshot: snap,
    policy: SAMPLE_POLICY,
    policyMeta: { fileName: "pricing-policy.json", sha256: "abc123" },
    now: new Date("2026-12-31T00:00:00Z"),
  });

  const annDup = run.findings.find((f) => f.customerEmail === "ann@demo.test" && f.ruleId === "RULE_DUP_SUB");
  const annDrift = run.findings.find((f) => f.customerEmail === "ann@demo.test" && f.ruleId === "RULE_PRICE_DRIFT");
  const qtyDup = run.findings.find((f) => f.customerEmail === "qty@demo.test" && f.ruleId === "RULE_DUP_SUB");
  const seatDisc = run.findings.find((f) => f.customerEmail === "seat@demo.test" && f.ruleId === "RULE_STUCK_DISCOUNT");

  assert.equal(annDup.monthlyExposureCents, 10000);
  assert.equal(annDrift, undefined);
  assert.equal(qtyDup.monthlyExposureCents, 14700);
  assert.equal(seatDisc.monthlyExposureCents, 2000);
});

test("F-05: Pagination fails closed on truncated cap, malformed 200, missing meta.pagination, and missing next URL", async () => {
  const adapter = new PaddleAdapter({ gatewayBaseUrl: "http://mock.local" });

  // 1. Malformed HTTP 200 missing data array
  adapter._request = async () => ({ ok: true, status: 200, latencyMs: 1, requestId: "m1", data: { unexpected: true } });
  await assert.rejects(() => adapter._paginate("/customers"), /malformed response schema/i);

  // 2. HTTP 200 {"data":[]} without meta.pagination must fail closed (never complete:true)
  adapter._request = async () => ({ ok: true, status: 200, latencyMs: 1, requestId: "m1b", data: { data: [] } });
  await assert.rejects(() => adapter._paginate("/customers"), /missing meta\.pagination\.has_more/i);

  // 3. has_more=true without pagination.next
  adapter._request = async () => ({ ok: true, status: 200, latencyMs: 1, requestId: "m2", data: { data: [], meta: { pagination: { has_more: true } } } });
  await assert.rejects(() => adapter._paginate("/customers"), /without a valid pagination\.next/i);

  // 4. Exceeding maxPages with has_more=true
  adapter._request = async () => ({
    ok: true, status: 200, latencyMs: 1, requestId: "m3",
    data: { data: [{ id: "x" }], meta: { pagination: { has_more: true, next: "https://sandbox-api.paddle.com/customers?after=x" } } },
  });
  await assert.rejects(() => adapter._paginate("/customers", 3), /exceeded pagination cap/i);
});

test("F-06: Zero-Secret Audit catches BOX_CLIENT_SECRET/XDG_SESSION_TOKEN, .env & extensionless id_rsa, and fails closed", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pesut-sec-"));
  const fakeKey = ["pdl", "sdbx", "apikey", "1234567890abcdef"].join("_");
  const fakePem = ["-----BEGIN", "RSA PRIVATE", "KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n"].join(" ");
  fs.writeFileSync(path.join(tmpDir, ".env"), `KEY=${fakeKey}\n`, "utf8");
  fs.writeFileSync(path.join(tmpDir, "id_rsa"), fakePem, "utf8");

  const res = runZeroSecretAudit(tmpDir, {
    BOX_CLIENT_SECRET: "opaque-secret-value",
    BOX_OAUTH_TOKEN: "opaque-token-value",
    XDG_SESSION_TOKEN: "opaque-xdg-token",
  });
  assert.equal(res.passed, false);
  assert.equal(res.envSecretHits.length, 3);
  assert.equal(res.fileSecretHits.length, 2);
  assert.equal(res.filesScanned, 2);
  fs.rmSync(tmpDir, { recursive: true, force: true });

  // Unreadable / non-existent root must fail closed
  const missing = runZeroSecretAudit(path.join(os.tmpdir(), "pesut-does-not-exist-xyz"));
  assert.equal(missing.passed, false);
  assert.equal(missing.incomplete, true);

  // Symlink regression test: a .env symlink pointing to an external credential MUST fail closed
  const symRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pesut-sym-root-"));
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), "pesut-sym-ext-"));
  const extSecret = path.join(extDir, "secret.env");
  fs.writeFileSync(path.join(symRoot, "safe.txt"), "hello\n", "utf8");
  fs.writeFileSync(extSecret, `KEY=${fakeKey}\n`, "utf8");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(extSecret, path.join(symRoot, ".env"));
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may forbid file symlinks; try directory junction fallback so test runs everywhere
    try {
      fs.symlinkSync(extDir, path.join(symRoot, "linked-dir"), "junction");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
  }
  if (symlinkCreated) {
    const symRes = runZeroSecretAudit(symRoot, { NODE_ENV: "test" });
    assert.equal(symRes.passed, false, "Symlink must NEVER pass zero-secret audit");
    assert.equal(symRes.incomplete, true, "Symlink must mark scan incomplete");
    assert.ok(symRes.scanErrors.length >= 1, "Symlink must record at least one scanError");
  }
  fs.rmSync(symRoot, { recursive: true, force: true });
  fs.rmSync(extDir, { recursive: true, force: true });
});

test("F-07: Read-only probe rejects generic/header-only gateway 403 and requires full Paddle JSON error envelope", async () => {
  const adapter = new PaddleAdapter({ gatewayBaseUrl: "http://mock.local" });
  // Proxy 403 with request-id header ONLY and no Paddle JSON meta.request_id / error.type / documentation_url
  adapter._request = async (p, { method = "GET" } = {}) => {
    if (method === "GET") return { ok: true, status: 200, latencyMs: 5, requestId: "r_ok", data: { data: [] } };
    return {
      ok: false, status: 403, latencyMs: 5, requestId: "hdr-only-req-id-1234",
      data: { error: { code: "forbidden", detail: "Forbidden: not authorized" } },
    };
  };
  const spoofed = await adapter.probeBlockedWrite({ realTransactionId: "txn_1" });
  assert.equal(spoofed.http403All, true);
  assert.equal(spoofed.paddleAuthoredAll, false);
  assert.equal(spoofed.passed, false);

  // Authentic Paddle 403 JSON envelope passes
  adapter._request = async (p, { method = "GET" } = {}) => {
    if (method === "GET") return { ok: true, status: 200, latencyMs: 5, requestId: "r_ok", data: { data: [] } };
    return {
      ok: false, status: 403, latencyMs: 5, requestId: "req_paddle_403",
      data: {
        error: {
          type: "request_error",
          code: "forbidden",
          detail: "Forbidden: not authorized to create customer",
          documentation_url: "https://developer.paddle.com/v1/errors/shared/forbidden",
        },
        meta: { request_id: "req_paddle_403" },
      },
    };
  };
  const genuine = await adapter.probeBlockedWrite({ realTransactionId: "txn_1" });
  assert.equal(genuine.paddleAuthoredAll, true);
  assert.equal(genuine.passed, true);
});

test("F-08 / R-02: Box retry verifies SHA-1 before reusing and fails closed (409) on changed content", async () => {
  const box = new BoxClient({ gatewayBaseUrl: "http://mock.box" });
  const storedFiles = [];
  let failSecond = true;

  box.ensureFolder = async (name) => ({ folder: { id: `fld_${name}`, name }, created: false, latencyMs: 10 });
  box.listFolder = async () => ({ entries: storedFiles.map((f) => ({ type: "file", ...f })), status: 200, latencyMs: 5 });
  box.uploadFile = async ({ fileName, content }) => {
    if (fileName === "findings.csv" && failSecond) {
      failSecond = false;
      throw new Error("Simulated transient 502 on findings.csv");
    }
    const id = `file_${storedFiles.length + 1}`;
    const sha1 = crypto.createHash("sha1").update(content, "utf8").digest("hex");
    storedFiles.push({ id, name: fileName, sha1, size: Buffer.byteLength(content) });
    return { ok: true, status: 201, latencyMs: 25, fileId: id, fileName, sha1, sizeBytes: Buffer.byteLength(content), endpointUsed: "/upload/files/content" };
  };

  const packFiles = [
    { fileName: "audit-report.md", content: "# report v1", contentType: "text/markdown" },
    { fileName: "findings.csv", content: "a,b", contentType: "text/csv" },
    { fileName: "evidence.json", content: "{}", contentType: "application/json" },
  ];

  // Attempt 1 fails on file #2 -> throws with structured partialResult
  let caught = null;
  try {
    await box.publishAuditPack({ rootFolderName: "Billing-Audits", runFolderName: "pesut-run_test", files: packFiles });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught?.partialResult);
  assert.equal(caught.partialResult.status, "partial");
  assert.equal(caught.partialResult.files.length, 1);
  assert.equal(caught.partialResult.failedFile.fileName, "findings.csv");

  // Attempt 2 with IDENTICAL content resumes idempotently -> verifies SHA-1 and completes 3/3
  const retryRes = await box.publishAuditPack({ rootFolderName: "Billing-Audits", runFolderName: "pesut-run_test", files: packFiles });
  assert.equal(retryRes.status, "complete");
  assert.equal(retryRes.files.length, 3);
  assert.equal(retryRes.files[0].reusedExisting, true);
  assert.equal(retryRes.files[0].contentHashVerified, true);
  assert.equal(storedFiles.length, 3);

  // Attempt 3 with CHANGED content in the SAME folder MUST fail closed (409), NEVER certify stale Box files as complete!
  const mutatedFiles = [
    { fileName: "audit-report.md", content: "# report v2 MUTATED AFTER EXCEPTION", contentType: "text/markdown" },
    { fileName: "findings.csv", content: "a,b,c", contentType: "text/csv" },
    { fileName: "evidence.json", content: "{\"changed\":true}", contentType: "application/json" },
  ];
  let mismatchErr = null;
  try {
    await box.publishAuditPack({ rootFolderName: "Billing-Audits", runFolderName: "pesut-run_test", files: mutatedFiles });
  } catch (err) {
    mismatchErr = err;
  }
  assert.ok(mismatchErr, "Expected changed-content retry in same folder to reject");
  assert.equal(mismatchErr.statusCode, 409);
  assert.equal(mismatchErr.partialResult.status, "conflict");
});
