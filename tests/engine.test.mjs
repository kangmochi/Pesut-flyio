import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runPesutAudit } from "../src/agent/engine.mjs";
import { buildEvidencePack } from "../src/agent/pack.mjs";
import { AgentStore } from "../src/agent/store.mjs";
import { runZeroSecretAudit, summarizeLatency } from "../src/agent/proof.mjs";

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
  const sec = runZeroSecretAudit(process.cwd());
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
});
