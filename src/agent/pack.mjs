import { formatMoney, isValidRunSchema } from "./engine.mjs";

/**
 * Generates the Bookkeeping-Ready Evidence Pack (3 real Box files):
 * 1. audit-report.md — Executive summary, triage decisions, global tax/net-earnings table, & action drafts
 * 2. findings.csv    — Deterministic currency-neutral spreadsheet-ready rows (CSV formula-injection safe)
 * 3. evidence.json   — Machine-verifiable object IDs, policy hash, & telemetry
 */
export function buildEvidencePack(run) {
  if (!isValidRunSchema(run)) {
    throw new Error("Cannot build evidence pack from a stale or incomplete audit run schema. Run a fresh live audit.");
  }

  const s = run.summary;
  const cur = s.currency || "USD";
  const escalated = run.findings.filter((f) => f.triageDecision === "ESCALATE TO OWNER");
  const suppressed = run.findings.filter((f) => f.triageDecision === "AUTO-SUPPRESSED");
  const byCur = Array.isArray(s.byCurrency) && s.byCurrency.length ? s.byCurrency : [];

  const summaryRows = s.mixedCurrencies
    ? [
        `| Completed Transactions Scanned | ${s.completedTransactionsScanned} across ${s.countriesObserved} country(ies) (${(s.currenciesObserved || []).join(", ")}) |`,
        `| Adjusted Transactions (Refunds/Chargebacks) | ${s.adjustedTransactionsCount || 0} |`,
        `| Multi-Currency Accounting | Separate per-currency totals below (no cross-currency summation) |`,
        ...byCur.map(
          (b) =>
            `| **${b.currencyCode} Totals** | Gross ${formatMoney(b.totalGrossCents, b.currencyCode)} · Disc -${formatMoney(b.totalDiscountCents, b.currencyCode)} · Tax ${formatMoney(b.totalTaxCents, b.currencyCode)} · Billed ${formatMoney(b.totalBilledCents, b.currencyCode)} · Fee ${formatMoney(b.totalFeeCents, b.currencyCode)} · **Net ${formatMoney(b.totalNetEarningsCents, b.currencyCode)}** |`
        ),
        `| Escalated Billing Risks | ${s.escalatedCount} |`,
        `| Auto-Suppressed Exceptions | ${s.suppressedCount} |`,
      ]
    : [
        `| Completed Transactions Scanned | ${s.completedTransactionsScanned} across ${s.countriesObserved} country(ies) |`,
        `| Adjusted Transactions (Refunds/Chargebacks) | ${s.adjustedTransactionsCount || 0} |`,
        `| Gross Subtotal (${s.adjustedTransactionsCount ? "adjusted-aware" : "original"}) | ${formatMoney(s.totalGrossCents, cur)} |`,
        `| Discounts Applied | -${formatMoney(s.totalDiscountCents, cur)} |`,
        `| Global Digital Tax Collected (MoR) | ${formatMoney(s.totalTaxCents, cur)} |`,
        `| Total Customer Billed (Gross − Discounts + Tax) | ${formatMoney(s.totalBilledCents, cur)} |`,
        ...(s.totalCreditCents > 0
          ? [
              `| Customer Credits Applied | -${formatMoney(s.totalCreditCents, cur)} |`,
              `| Amount Due After Credits (Grand Total) | ${formatMoney(s.totalGrandTotalCents, cur)} |`,
            ]
          : []),
        `| Paddle Fees | ${formatMoney(s.totalFeeCents, cur)} |`,
        `| **Net Earnings (${s.adjustedTransactionsCount ? "Adjusted" : "Current"})** | **${formatMoney(s.totalNetEarningsCents, cur)}** |`,
        `| Escalated Billing Risks | ${s.escalatedCount} (${formatMoney(s.monthlyExposureCents, cur)}/mo exposure) |`,
        `| Auto-Suppressed Exceptions | ${s.suppressedCount} |`,
      ];

  // 1. audit-report.md
  const md = [
    `# Pesut Bookkeeping & Billing Audit Report`,
    ``,
    `- **Run ID:** \`${run.runId}\` (Schema v${run.schemaVersion})`,
    `- **Generated At:** ${run.createdAt}`,
    `- **Billing Adapter:** \`${run.provider}\` (${run.environment} — bookkeeping-ready evidence pack)`,
    `- **Box Policy File:** \`/${run.policyMeta?.folderName || "Billing-Policies"}/${run.policyMeta?.fileName || "pricing-policy.json"}\` (SHA-256: \`${(run.policyMeta?.sha256 || "n/a").slice(0, 16)}...\`)`,
    ``,
    `## 1. Executive Summary`,
    ``,
    `| Metric | Value |`,
    `| --- | --- |`,
    ...summaryRows,
    ``,
    `## 2. Global Digital Tax, Fee & Net-Earnings Breakdown by Country & Currency`,
    ``,
    `| Country | Currency | Completed Txns | Gross Subtotal | Discounts | Digital Tax | Customer Billed | Effective Tax % | Paddle Fee | Net Earnings |`,
    `| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
    ...(run.taxByCountry.length > 0
      ? run.taxByCountry.map(
          (c) =>
            `| ${c.countryCode} | ${c.currencyCode} | ${c.transactionCount} | ${formatMoney(c.subtotalCents, c.currencyCode)} | -${formatMoney(c.discountCents || 0, c.currencyCode)} | ${formatMoney(c.taxCents, c.currencyCode)} | ${formatMoney(c.billedCents ?? Math.max(0, c.subtotalCents - (c.discountCents || 0)) + c.taxCents, c.currencyCode)} | ${c.effectiveTaxRatePct}% | ${formatMoney(c.feeCents, c.currencyCode)} | **${formatMoney(c.earningsCents, c.currencyCode)}** |`
        )
      : [`| *(none)* | — | 0 | $0.00 | -$0.00 | $0.00 | $0.00 | 0% | $0.00 | $0.00 |`]),
    ``,
    `## 3. Escalated Findings & Human-in-the-Loop Action Queue (${escalated.length})`,
    ``,
    ...(escalated.length > 0
      ? escalated.flatMap((f, idx) => [
          `### ${idx + 1}. [${f.severity}] ${f.title}`,
          `- **Rule:** \`${f.ruleId}\` (${f.ruleName}) | **Delta:** \`${f.deltaStatus}\``,
          `- **Customer:** ${f.customerEmail || "n/a"} | **Object IDs:** \`${(f.objectIds || []).join(", ")}\``,
          `- **Monthly Exposure:** ${formatMoney(f.monthlyExposureCents, f.currencyCode)}`,
          `- **Expected (Box Policy):** ${f.evidence?.expected}`,
          `- **Actual (Live Billing API):** ${f.evidence?.actual}`,
          `- **Drafted Action:** ${f.actionDraft?.headline}`,
          ...(f.actionDraft?.steps || []).map((st) => `  - ${st}`),
          ``,
        ])
      : [`No active escalated billing anomalies detected in this run.`, ``]),
    `## 4. Auto-Suppressed Exceptions (${suppressed.length})`,
    ``,
    ...(suppressed.length > 0
      ? suppressed.map(
          (f) =>
            `- \`${f.ruleId}\` — **${f.title}** | Reason: _"${f.exception?.reason || "Approved by owner"}"_ (approved ${f.exception?.updatedAt || ""})`
        )
      : [`None.`]),
    ``,
    `---`,
    `_Generated deterministically by **Pesut** on Fly.io Sprites with zero-secret read-only credentials (no LLM arithmetic)._`,
  ].join("\n");

  // 2. findings.csv (currency-neutral columns with explicit ISO currency column)
  const csvRows = [
    [
      "section",
      "id_or_country",
      "rule_or_basis",
      "currency",
      "triage_status",
      "delta",
      "customer_email",
      "object_ids",
      "gross_or_exposure_amount",
      "discount_amount",
      "tax_amount",
      "billed_amount",
      "fee_amount",
      "net_earnings_amount",
      "detail",
    ].join(","),
  ];

  for (const f of run.findings) {
    csvRows.push(
      [
        "FINDING",
        f.fingerprint,
        f.ruleId,
        f.currencyCode || cur,
        f.triageDecision,
        f.deltaStatus,
        f.customerEmail || "",
        (f.objectIds || []).join(";"),
        (Number(f.monthlyExposureCents || 0) / 100).toFixed(2),
        "",
        "",
        "",
        "",
        "",
        f.title,
      ]
        .map(csvEscape)
        .join(",")
    );
  }

  for (const c of run.taxByCountry) {
    const billed = c.billedCents ?? Math.max(0, c.subtotalCents - (c.discountCents || 0)) + c.taxCents;
    csvRows.push(
      [
        "TAX_BY_COUNTRY",
        c.countryCode,
        c.adjustedCount > 0 ? "ADJUSTED_TXNS" : "COMPLETED_TXNS",
        c.currencyCode,
        "RECONCILED",
        `${c.transactionCount}_txns`,
        "",
        (c.transactionIds || []).join(";"),
        (c.subtotalCents / 100).toFixed(2),
        ((c.discountCents || 0) / 100).toFixed(2),
        (c.taxCents / 100).toFixed(2),
        (billed / 100).toFixed(2),
        (c.feeCents / 100).toFixed(2),
        (c.earningsCents / 100).toFixed(2),
        `Effective tax ${c.effectiveTaxRatePct}%`,
      ]
        .map(csvEscape)
        .join(",")
    );
  }

  // 3. evidence.json
  const evidenceJson = JSON.stringify(
    {
      schema: "pesut.evidence.v2",
      schemaVersion: run.schemaVersion,
      runId: run.runId,
      createdAt: run.createdAt,
      provider: run.provider,
      environment: run.environment,
      completeness: run.completeness,
      policyMeta: run.policyMeta,
      summary: run.summary,
      taxByCountry: run.taxByCountry,
      findings: run.findings,
      resolvedFindings: run.resolvedFindings,
      telemetry: run.telemetry,
    },
    null,
    2
  );

  return [
    { fileName: "audit-report.md", content: md, contentType: "text/markdown; charset=utf-8" },
    { fileName: "findings.csv", content: csvRows.join("\n"), contentType: "text/csv; charset=utf-8" },
    { fileName: "evidence.json", content: evidenceJson, contentType: "application/json; charset=utf-8" },
  ];
}

function csvEscape(val) {
  let s = String(val ?? "");
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR)
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
