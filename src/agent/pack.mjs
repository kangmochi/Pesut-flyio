import { formatMoney } from "./engine.mjs";

/**
 * Generates the Bookkeeping-Ready Evidence Pack (3 real Box files):
 * 1. audit-report.md — Executive summary, triage decisions, global tax/net-earnings table, & action drafts
 * 2. findings.csv    — Deterministic spreadsheet-ready rows
 * 3. evidence.json   — Machine-verifiable object IDs, policy hash, & telemetry
 */
export function buildEvidencePack(run) {
  const s = run.summary;
  const cur = s.currency || "USD";
  const escalated = run.findings.filter((f) => f.triageDecision === "ESCALATE TO OWNER");
  const suppressed = run.findings.filter((f) => f.triageDecision === "AUTO-SUPPRESSED");

  // 1. audit-report.md
  const md = [
    `# Pesut Bookkeeping & Billing Audit Report`,
    ``,
    `- **Run ID:** \`${run.runId}\``,
    `- **Generated At:** ${run.createdAt}`,
    `- **Billing Adapter:** \`${run.provider}\` (${run.environment} — bookkeeping-ready evidence pack)`,
    `- **Box Policy File:** \`/${run.policyMeta?.folderName || "Billing-Policies"}/${run.policyMeta?.fileName || "pricing-policy.json"}\` (SHA-256: \`${(run.policyMeta?.sha256 || "n/a").slice(0, 16)}...\`)`,
    ``,
    `## 1. Executive Summary`,
    ``,
    `| Metric | Value |`,
    `| --- | --- |`,
    `| Completed Transactions Scanned | ${s.completedTransactionsScanned} across ${s.countriesObserved} country(ies) |`,
    `| Gross Subtotal | ${formatMoney(s.totalGrossCents, cur)} |`,
    `| Discounts Applied | -${formatMoney(s.totalDiscountCents || 0, cur)} |`,
    `| Global Digital Tax Collected (MoR) | ${formatMoney(s.totalTaxCents, cur)} |`,
    `| Total Customer Billed (Gross − Discounts + Tax) | ${formatMoney(s.totalBilledCents ?? Math.max(0, (s.totalGrossCents || 0) - (s.totalDiscountCents || 0)) + (s.totalTaxCents || 0), cur)} |`,
    `| Paddle Fees | ${formatMoney(s.totalFeeCents, cur)} |`,
    `| **Net Earnings** | **${formatMoney(s.totalNetEarningsCents, cur)}** |`,
    `| Escalated Billing Risks | ${s.escalatedCount} (${formatMoney(s.monthlyExposureCents, cur)}/mo exposure) |`,
    `| Auto-Suppressed Exceptions | ${s.suppressedCount} |`,
    ``,
    `## 2. Global Digital Tax, Fee & Net-Earnings Breakdown by Country`,
    ``,
    `| Country | Completed Txns | Gross Subtotal | Digital Tax | Effective Tax % | Paddle Fee | Net Earnings |`,
    `| --- | ---: | ---: | ---: | ---: | ---: | ---: |`,
    ...(run.taxByCountry.length > 0
      ? run.taxByCountry.map(
          (c) =>
            `| ${c.countryCode} | ${c.transactionCount} | ${formatMoney(c.subtotalCents, c.currencyCode)} | ${formatMoney(c.taxCents, c.currencyCode)} | ${c.effectiveTaxRatePct}% | ${formatMoney(c.feeCents, c.currencyCode)} | **${formatMoney(c.earningsCents, c.currencyCode)}** |`
        )
      : [`| *(none)* | 0 | $0.00 | $0.00 | 0% | $0.00 | $0.00 |`]),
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

  // 2. findings.csv
  const csvRows = [
    [
      "section",
      "id_or_country",
      "rule_or_currency",
      "triage_status",
      "delta",
      "customer_email",
      "object_ids",
      "gross_or_exposure_usd",
      "tax_usd",
      "fee_usd",
      "net_earnings_usd",
      "detail",
    ].join(","),
  ];

  for (const f of run.findings) {
    csvRows.push(
      [
        "FINDING",
        f.fingerprint,
        f.ruleId,
        f.triageDecision,
        f.deltaStatus,
        f.customerEmail || "",
        (f.objectIds || []).join(";"),
        (Number(f.monthlyExposureCents || 0) / 100).toFixed(2),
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
    csvRows.push(
      [
        "TAX_BY_COUNTRY",
        c.countryCode,
        c.currencyCode,
        "COMPLETED_TXNS",
        `${c.transactionCount}_txns`,
        "",
        (c.transactionIds || []).join(";"),
        (c.subtotalCents / 100).toFixed(2),
        (c.taxCents / 100).toFixed(2),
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
      schema: "pesut.evidence.v1",
      runId: run.runId,
      createdAt: run.createdAt,
      provider: run.provider,
      environment: run.environment,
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
