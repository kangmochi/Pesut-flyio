import crypto from "node:crypto";

/**
 * Pesut 4-Cycle Autonomous Agent Loop (100% deterministic — 0 LLM math):
 * 1. Observe & Reason against Personal Policy (Paddle live + Box pricing-policy.json + SQLite memory)
 * 2. Run 3 Core Deterministic Billing Rules + Global Tax/Fee/Net-Earnings per Country
 * 3. Autonomous Triage (AUTO-SUPPRESSED vs ESCALATE TO OWNER) + Delta Tracking
 * 4. Human-in-the-Loop Action Drafting (Action Queue awaiting owner approval)
 */
export function runPesutAudit({ snapshot, policy, policyMeta, previousRun = null, exceptionMap = new Map(), now = new Date() }) {
  const runId = `run_${now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}_${crypto.randomBytes(2).toString("hex")}`;
  const rawFindings = [];

  // ---------------------------------------------------------------------------
  // RULE 1: Duplicate Active Subscriptions for the same customer email
  // ---------------------------------------------------------------------------
  const activeByEmailAndPlan = new Map();
  for (const sub of snapshot.subscriptions || []) {
    if (sub.status !== "active") continue;
    const email = String(sub.customerEmail || "").trim().toLowerCase();
    if (!email) continue;

    for (const item of sub.items || []) {
      const key = `${email}::${item.priceId || item.planKey}`;
      if (!activeByEmailAndPlan.has(key)) activeByEmailAndPlan.set(key, []);
      activeByEmailAndPlan.get(key).push({ sub, item });
    }
  }

  for (const [groupKey, entries] of activeByEmailAndPlan.entries()) {
    if (entries.length < 2) continue;
    const [email] = groupKey.split("::");
    const subIds = entries.map((e) => e.sub.id).sort();
    const customerIds = [...new Set(entries.map((e) => e.sub.customerId))].sort();
    const planLabel = entries[0].item.priceName || entries[0].item.planKey;
    const unitCents = entries[0].item.unitAmountCents || 0;
    const extraCount = entries.length - 1;
    const exposureCents = unitCents * extraCount;
    const fingerprint = makeFingerprint("RULE_DUP_SUB", email, entries[0].item.priceId || entries[0].item.planKey);

    rawFindings.push({
      fingerprint,
      ruleId: "RULE_DUP_SUB",
      ruleName: "Duplicate Active Subscription",
      severity: "CRITICAL",
      customerEmail: email,
      customerIds,
      objectIds: subIds,
      currencyCode: entries[0].sub.currencyCode || policy.currency || "USD",
      monthlyExposureCents: exposureCents,
      title: `${entries.length} active "${planLabel}" subscriptions on ${email}`,
      evidence: {
        expected: `At most 1 active subscription per plan for ${email}`,
        actual: `${entries.length} concurrent active subscriptions (${subIds.join(", ")}) across ${customerIds.length} customer record(s)`,
        subscriptionIds: subIds,
        customerIds,
        unitAmountCents: unitCents,
      },
      actionDraft: {
        kind: "REMEDIATION_AND_OUTREACH",
        headline: `Confirm whether ${email} intentionally holds ${entries.length} active seats`,
        readOnlyNote: "Blocked from auto-canceling: Pesut holds a read-only Paddle key (HTTP 403 on write).",
        steps: [
          `Inspect subscriptions ${subIds.join(" and ")} in Paddle Dashboard.`,
          `If accidental duplicate, cancel ${subIds[subIds.length - 1]} and issue a prorated adjustment for ${formatMoney(exposureCents, entries[0].sub.currencyCode)}.`,
          `If intentional multi-seat purchase, click "Approve Exception" so Pesut auto-suppresses this pair on future runs.`,
        ],
        emailDraft: {
          to: email,
          subject: `Quick billing check on your ${planLabel} subscription`,
          body: `Hi ${entries[0].sub.customerName || "there"},\n\nOur billing audit noticed ${entries.length} active ${planLabel} subscriptions (${subIds.join(", ")}) under ${email}. If you only meant to have one active plan, just reply here and I'll cancel the extra subscription and refund the duplicate charge right away.\n\nBest,\nFounder`,
        },
      },
    });
  }

  // ---------------------------------------------------------------------------
  // RULE 2: Expired / Stuck Discount or Price Drift vs Box `pricing-policy.json`
  // ---------------------------------------------------------------------------
  const expiredDiscountSet = new Set(
    (policy.expired_discounts || []).map((c) => String(c).trim().toUpperCase())
  );

  for (const sub of snapshot.subscriptions || []) {
    if (sub.status !== "active") continue;

    // 2A. Expired or disallowed discount still attached to active subscription
    if (sub.discountId || sub.discountCode) {
      const codeUpper = String(sub.discountCode || sub.discountId).trim().toUpperCase();
      const idUpper = String(sub.discountId || "").trim().toUpperCase();
      const isPolicyExpired = expiredDiscountSet.has(codeUpper) || expiredDiscountSet.has(idUpper);
      const isDateExpired =
        Boolean(sub.discountExpiresAt) && new Date(sub.discountExpiresAt).getTime() < now.getTime();
      const isStatusExpired = sub.discountStatus === "expired" || sub.discountStatus === "archived";

      if (isPolicyExpired || isDateExpired || isStatusExpired) {
        const baseCents = (sub.items || []).reduce(
          (acc, it) => acc + (it.unitAmountCents || 0) * (it.quantity || 1),
          0
        );
        let monthlyLeakCents = 0;
        if (sub.discountType === "percentage") {
          monthlyLeakCents = Math.round(baseCents * (Number(sub.discountAmount || 0) / 100));
        } else if (sub.discountType === "flat" || sub.discountType === "flat_per_seat") {
          monthlyLeakCents = Math.round(Number(sub.discountAmount || 0));
        }

        const fingerprint = makeFingerprint("RULE_STUCK_DISCOUNT", sub.id, codeUpper);
        const reasons = [];
        if (isPolicyExpired) reasons.push(`listed in Box expired_discounts (${codeUpper})`);
        if (isDateExpired) reasons.push(`expired on ${sub.discountExpiresAt}`);
        if (isStatusExpired) reasons.push(`Paddle discount status is "${sub.discountStatus}"`);

        rawFindings.push({
          fingerprint,
          ruleId: "RULE_STUCK_DISCOUNT",
          ruleName: "Stuck / Expired Discount vs Box Policy",
          severity: "CRITICAL",
          customerEmail: sub.customerEmail,
          customerIds: [sub.customerId],
          objectIds: [sub.id, sub.discountId].filter(Boolean),
          currencyCode: sub.currencyCode || policy.currency || "USD",
          monthlyExposureCents: monthlyLeakCents,
          title: `Expired discount "${sub.discountCode}" still attached to ${sub.id}`,
          evidence: {
            expected: `No expired promo codes (${[...expiredDiscountSet].join(", ") || "none"}) active on renewing subscriptions per Box policy`,
            actual: `Subscription ${sub.id} (${sub.customerEmail}) still carries discount ${sub.discountCode} (${reasons.join("; ")})`,
            subscriptionId: sub.id,
            discountId: sub.discountId,
            discountCode: sub.discountCode,
            baseAmountCents: baseCents,
            estimatedMonthlyDiscountCents: monthlyLeakCents,
          },
          actionDraft: {
            kind: "POLICY_REMEDIATION",
            headline: `Remove expired discount ${sub.discountCode} before next renewal (${sub.nextBilledAt || "upcoming"})`,
            readOnlyNote: "Pesut cannot mutate subscriptions (read-only key). Execute manually or approve as a grandfathered exception.",
            steps: [
              `Open subscription ${sub.id} in Paddle and remove discount ${sub.discountId || sub.discountCode}.`,
              `Verify next billed amount restores to ${formatMoney(baseCents, sub.currencyCode)}.`,
              `Or click "Approve Exception" if ${sub.customerEmail} is intentionally grandfathered.`,
            ],
            emailDraft: {
              to: sub.customerEmail,
              subject: `Heads-up: promotional discount ${sub.discountCode} ending soon`,
              body: `Hi ${sub.customerName || "there"},\n\nJust a quick heads-up that the promotional discount (${sub.discountCode}) on your subscription (${sub.id}) has passed its promotional window and will roll back to standard pricing (${formatMoney(baseCents, sub.currencyCode)}/mo) on your next billing cycle.\n\nReply if you have any questions!\n\nBest,\nFounder`,
            },
          },
        });
      }
    }

    // 2B. Price drift against Box `pricing-policy.json` plan table
    for (const item of sub.items || []) {
      const policyPlan = policy.plans?.[item.planKey];
      if (!policyPlan || policyPlan.expected_amount_cents === undefined) continue;
      const expected = Number(policyPlan.expected_amount_cents);
      const actual = Number(item.unitAmountCents || 0);
      if (actual !== expected) {
        const diff = Math.abs(expected - actual) * (item.quantity || 1);
        const fingerprint = makeFingerprint("RULE_PRICE_DRIFT", sub.id, item.priceId);
        rawFindings.push({
          fingerprint,
          ruleId: "RULE_PRICE_DRIFT",
          ruleName: "Price Drift vs Box Policy",
          severity: actual < expected ? "CRITICAL" : "REVIEW",
          customerEmail: sub.customerEmail,
          customerIds: [sub.customerId],
          objectIds: [sub.id, item.priceId],
          currencyCode: sub.currencyCode || policy.currency || "USD",
          monthlyExposureCents: actual < expected ? diff : 0,
          title: `Price drift on ${sub.id}: billed ${formatMoney(actual, sub.currencyCode)} vs Box policy ${formatMoney(expected, sub.currencyCode)}`,
          evidence: {
            expected: `${policyPlan.label} = ${formatMoney(expected, sub.currencyCode)} (Box pricing-policy.json)`,
            actual: `${item.priceName} = ${formatMoney(actual, sub.currencyCode)} on subscription ${sub.id}`,
            subscriptionId: sub.id,
            priceId: item.priceId,
            planKey: item.planKey,
          },
          actionDraft: {
            kind: "POLICY_REMEDIATION",
            headline: `Reconcile ${sub.id} against Box plan "${policyPlan.label}"`,
            readOnlyNote: "Read-only mode active; no automatic price update executed.",
            steps: [
              `Check whether ${sub.customerEmail} is on a legacy price (${item.priceId}).`,
              `Update Box pricing-policy.json or migrate the subscription price in Paddle.`,
            ],
            emailDraft: null,
          },
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // RULE 3: Zombie `past_due` Subscriptions exceeding max_past_due_days (default 7)
  // ---------------------------------------------------------------------------
  const maxPastDueDays = Number(policy.max_past_due_days ?? 7);
  for (const sub of snapshot.subscriptions || []) {
    if (sub.status !== "past_due") continue;
    const sinceDate = sub.pastDueSince ? new Date(sub.pastDueSince) : now;
    const daysPastDue = Math.max(0, Math.floor((now.getTime() - sinceDate.getTime()) / (1000 * 60 * 60 * 24)));
    const mrrCents = (sub.items || []).reduce(
      (acc, it) => acc + (it.unitAmountCents || 0) * (it.quantity || 1),
      0
    );

    if (daysPastDue >= maxPastDueDays || policy.flag_all_past_due === true) {
      const fingerprint = makeFingerprint("RULE_PAST_DUE", sub.id);
      rawFindings.push({
        fingerprint,
        ruleId: "RULE_PAST_DUE",
        ruleName: `Zombie past_due Subscription (>${maxPastDueDays}d)`,
        severity: "CRITICAL",
        customerEmail: sub.customerEmail,
        customerIds: [sub.customerId],
        objectIds: [sub.id],
        currencyCode: sub.currencyCode || policy.currency || "USD",
        monthlyExposureCents: mrrCents,
        title: `Subscription ${sub.id} (${sub.customerEmail}) past_due for ${daysPastDue} day(s)`,
        evidence: {
          expected: `Subscriptions past_due must resolve within ${maxPastDueDays} day(s) per Box policy`,
          actual: `Status is "past_due" since ${sub.pastDueSince || "unknown"} (${daysPastDue} days; ${formatMoney(mrrCents, sub.currencyCode)}/mo at risk)`,
          subscriptionId: sub.id,
          daysPastDue,
          maxPastDueDays,
        },
        actionDraft: {
          kind: "CUSTOMER_DUNNING_DRAFT",
          headline: `Send payment-method recovery note to ${sub.customerEmail}`,
          readOnlyNote: "Pesut does not auto-cancel or send unsolicited emails; copy & send when approved.",
          steps: [
            `Review failed payment attempts for ${sub.id} in Paddle.`,
            `Send the drafted recovery email below so the customer can update their payment method.`,
            `Revoke zombie app entitlement if unresolved after follow-up.`,
          ],
          emailDraft: {
            to: sub.customerEmail,
            subject: `Action needed: keep your account active (payment renewal failed)`,
            body: `Hi ${sub.customerName || "there"},\n\nIt looks like the latest renewal payment (${formatMoney(mrrCents, sub.currencyCode)}) for your subscription (${sub.id}) couldn't go through and has been past due for ${daysPastDue} days. You can update your payment method anytime via your Paddle billing link so your access stays uninterrupted.\n\nLet me know if you need any help!\n\nBest,\nFounder`,
          },
        },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // CYCLE 3: Autonomous Triage (AUTO-SUPPRESSED vs ESCALATE TO OWNER) + Delta
  // ---------------------------------------------------------------------------
  const prevFingerprints = new Set((previousRun?.findings || []).map((f) => f.fingerprint));
  const currentFingerprints = new Set();

  const triagedFindings = rawFindings.map((f) => {
    currentFingerprints.add(f.fingerprint);
    const ex = exceptionMap.get(f.fingerprint) || null;
    const isSuppressed = Boolean(ex);
    const delta = !previousRun
      ? "NEW"
      : prevFingerprints.has(f.fingerprint)
        ? "PERSISTING"
        : "NEW";

    return {
      ...f,
      triageDecision: isSuppressed ? "AUTO-SUPPRESSED" : "ESCALATE TO OWNER",
      deltaStatus: isSuppressed ? "SUPPRESSED" : delta,
      exception: ex,
    };
  });

  // Detect findings that existed in previousRun and are now RESOLVED
  const resolvedFindings = [];
  if (previousRun?.findings) {
    for (const prev of previousRun.findings) {
      if (!currentFingerprints.has(prev.fingerprint)) {
        resolvedFindings.push({
          fingerprint: prev.fingerprint,
          ruleId: prev.ruleId,
          title: prev.title,
          customerEmail: prev.customerEmail,
          deltaStatus: "RESOLVED",
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // MODULE 4: Global Digital Tax, Fee & Net-Earnings Breakdown per Country
  // (Strictly from `status=completed` transactions with `include=address`)
  // ---------------------------------------------------------------------------
  const byCountry = new Map();
  let totalGrossCents = 0;
  let totalDiscountCents = 0;
  let totalTaxCents = 0;
  let totalBilledCents = 0;
  let totalFeeCents = 0;
  let totalNetEarningsCents = 0;
  let feePendingCount = 0;

  for (const txn of snapshot.completedTransactions || []) {
    const cc = txn.countryCode || "UNKNOWN";
    if (!byCountry.has(cc)) {
      byCountry.set(cc, {
        countryCode: cc,
        currencyCode: txn.currencyCode || "USD",
        transactionCount: 0,
        subtotalCents: 0,
        discountCents: 0,
        taxCents: 0,
        feeCents: 0,
        earningsCents: 0,
        taxRatesObserved: new Set(),
        transactionIds: [],
      });
    }
    const bucket = byCountry.get(cc);
    bucket.transactionCount += 1;
    bucket.subtotalCents += txn.subtotalCents || 0;
    bucket.discountCents += txn.discountCents || 0;
    bucket.taxCents += txn.taxCents || 0;
    if (txn.feeCents !== null && txn.feeCents !== undefined) {
      bucket.feeCents += txn.feeCents;
      totalFeeCents += txn.feeCents;
    } else {
      feePendingCount += 1;
    }
    if (txn.earningsCents !== null && txn.earningsCents !== undefined) {
      bucket.earningsCents += txn.earningsCents;
      totalNetEarningsCents += txn.earningsCents;
    }
    for (const tr of txn.taxRates || []) {
      if (tr.taxRate) bucket.taxRatesObserved.add(tr.taxRate);
    }
    bucket.transactionIds.push(txn.id);

    totalGrossCents += txn.subtotalCents || 0;
    totalDiscountCents += txn.discountCents || 0;
    totalTaxCents += txn.taxCents || 0;
    totalBilledCents += txn.totalCents || Math.max(0, (txn.subtotalCents || 0) - (txn.discountCents || 0)) + (txn.taxCents || 0);
  }

  const taxByCountry = [...byCountry.values()]
    .map((b) => {
      const taxableCents = Math.max(0, b.subtotalCents - (b.discountCents || 0));
      return {
        countryCode: b.countryCode,
        currencyCode: b.currencyCode,
        transactionCount: b.transactionCount,
        subtotalCents: b.subtotalCents,
        discountCents: b.discountCents || 0,
        taxCents: b.taxCents,
        feeCents: b.feeCents,
        earningsCents: b.earningsCents,
        effectiveTaxRatePct:
          taxableCents > 0 ? Number(((b.taxCents / taxableCents) * 100).toFixed(2)) : 0,
        taxRatesObserved: [...b.taxRatesObserved],
        transactionIds: b.transactionIds,
      };
    })
    .sort((a, b) => b.earningsCents - a.earningsCents || b.subtotalCents - a.subtotalCents);

  // ---------------------------------------------------------------------------
  // Summary & Action Queue
  // ---------------------------------------------------------------------------
  const escalated = triagedFindings.filter((f) => f.triageDecision === "ESCALATE TO OWNER");
  const suppressed = triagedFindings.filter((f) => f.triageDecision === "AUTO-SUPPRESSED");
  const totalExposureCents = escalated.reduce((acc, f) => acc + (f.monthlyExposureCents || 0), 0);

  const summary = {
    currency: (policy.currency || "USD").toUpperCase(),
    customersScanned: (snapshot.customers || []).length,
    subscriptionsScanned: (snapshot.subscriptions || []).length,
    completedTransactionsScanned: (snapshot.completedTransactions || []).length,
    countriesObserved: taxByCountry.length,
    totalGrossCents,
    totalDiscountCents,
    totalTaxCents,
    totalBilledCents,
    totalFeeCents,
    totalNetEarningsCents,
    feePendingCount,
    escalatedCount: escalated.length,
    suppressedCount: suppressed.length,
    resolvedCount: resolvedFindings.length,
    monthlyExposureCents: totalExposureCents,
  };

  return {
    runId,
    createdAt: now.toISOString(),
    provider: snapshot.provider || "paddle",
    environment: snapshot.environment || "sandbox",
    policyMeta,
    summary,
    findings: triagedFindings,
    resolvedFindings,
    taxByCountry,
    telemetry: snapshot.telemetry || [],
    boxPublishResult: null,
  };
}

export function makeFingerprint(...parts) {
  return crypto
    .createHash("sha256")
    .update(parts.map((p) => String(p || "").trim().toLowerCase()).join("|"))
    .digest("hex")
    .slice(0, 16);
}

export function formatMoney(cents, currency = "USD") {
  if (cents === null || cents === undefined) return "N/A";
  const amount = (Number(cents) / 100).toFixed(2);
  const sym = String(currency).toUpperCase() === "USD" ? "$" : `${String(currency).toUpperCase()} `;
  return `${sym}${amount}`;
}
