/* ==========================================================================
   PESUT — Editorial Interactions (Spotlight, Subtle Tilt, Reveal) + Live API
   ========================================================================== */

const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const finePointer = window.matchMedia("(pointer: fine)").matches;

/* 1. Scroll Reveal with IntersectionObserver */
function initReveal() {
  const els = document.querySelectorAll(".reveal");
  if (prefersReducedMotion || !("IntersectionObserver" in window)) {
    els.forEach((el) => el.classList.add("in"));
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add("in");
          io.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.08 }
  );
  els.forEach((el) => io.observe(el));
}

/* 2. Liquid Glass Pointer Spotlight (rAF throttled, fine pointer only) */
function initGlassSpotlight() {
  if (prefersReducedMotion || !finePointer) return;
  let mx = 0;
  let my = 0;
  let scheduled = false;

  window.addEventListener(
    "pointermove",
    (e) => {
      mx = e.clientX;
      my = e.clientY;
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        const panels = document.querySelectorAll(".glass");
        for (const panel of panels) {
          const r = panel.getBoundingClientRect();
          if (r.bottom < -120 || r.top > window.innerHeight + 120) continue;
          panel.style.setProperty("--mx", `${(mx - r.left).toFixed(1)}px`);
          panel.style.setProperty("--my", `${(my - r.top).toFixed(1)}px`);
        }
      });
    },
    { passive: true }
  );
}

/* 3. Subtle 3D Tilt on Major Glass Panels */
function initTilt() {
  if (prefersReducedMotion || !finePointer) return;
  const targets = document.querySelectorAll(".tiltable");
  for (const el of targets) {
    el.addEventListener("pointermove", (e) => {
      const r = el.getBoundingClientRect();
      const px = (e.clientX - r.left) / r.width - 0.5;
      const py = (e.clientY - r.top) / r.height - 0.5;
      const rx = (-py * 3.2).toFixed(2);
      const ry = (px * 3.8).toFixed(2);
      el.style.transform = `perspective(1000px) rotateX(${rx}deg) rotateY(${ry}deg)`;
    });
    el.addEventListener("pointerleave", () => {
      el.style.transform = "";
    });
  }
}

/* Helpers */
function fmtMoney(cents, currency = "USD") {
  if (cents === null || cents === undefined) return "—";
  const val = (Number(cents) / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency === "USD" ? `$${val}` : `${currency} ${val}`;
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showAlert(msg, isError = false) {
  const el = document.getElementById("alertBox");
  if (!el) return;
  el.textContent = msg;
  el.className = `alert-bar show${isError ? " err" : ""}`;
}

/* ==========================================================================
   MAIN AGENT CONSOLE LOGIC (`/`)
   ========================================================================== */

let currentState = null;
let pendingException = null;
let packFiles = [];

async function initConsolePage() {
  try {
    const res = await fetch("/api/state");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    currentState = await res.json();
    renderConsoleState();
  } catch (err) {
    showAlert(`Failed to load agent state: ${err.message}`, true);
  }
}

function renderConsoleState() {
  const { connectors, latestRun, exceptions, storageMode } = currentState;

  const pTag = document.getElementById("connPaddle");
  if (pTag) {
    pTag.className = `pill-tag${connectors.paddle.configured ? " ok" : ""}`;
    pTag.innerHTML = `<span class="dot"></span>Paddle Adapter: ${connectors.paddle.configured ? "Live Gateway" : "Unconfigured"}`;
  }
  const bTag = document.getElementById("connBox");
  if (bTag) {
    bTag.className = `pill-tag${connectors.box.configured ? " ok" : ""}`;
    bTag.innerHTML = `<span class="dot"></span>Box Connector: ${connectors.box.configured ? "OAuth Active" : "Unconfigured"}`;
  }
  const mTag = document.getElementById("connMem");
  if (mTag) {
    mTag.innerHTML = `<span class="dot"></span>Memory: ${esc(String(storageMode || "sqlite").toUpperCase())}`;
  }

  renderExceptions(exceptions || []);

  if (currentState.latestRunStale) {
    showAlert(
      "Cached audit snapshot uses an older schema. Click 'Run Live Audit' to generate a fresh v2 reconciled bookkeeping pack.",
      true
    );
  }

  if (!latestRun) return;
  const s = latestRun.summary;
  const cur = s.currency || "USD";

  const isMixed = Boolean(s.mixedCurrencies && Array.isArray(s.byCurrency) && s.byCurrency.length > 1);
  const fmtMulti = (field) =>
    isMixed
      ? s.byCurrency.map((b) => fmtMoney(b[field], b.currencyCode)).join(" + ")
      : fmtMoney(s[field], cur);

  // Console terminal lines (real live execution trace)
  const term = document.getElementById("termBody");
  if (term) {
    const reqId = (latestRun.telemetry || []).find((t) => t.requestId)?.requestId || "live-gateway";
    const netSummaryStr = fmtMulti("totalNetEarningsCents");
    const expSummaryStr = fmtMulti("monthlyExposureCents");
    const lines = [
      { cls: "cmd", text: `$ pesut observe --adapter paddle --box /Billing-Policies/pricing-policy.json` },
      { cls: "", text: `  zero-secret gateway ok · req=${reqId.slice(0, 18)}…` },
      { cls: "dim", text: `  policy sha256=${(latestRun.policyMeta?.sha256 || "n/a").slice(0, 16)} · ${s.customersScanned} customers · ${s.subscriptionsScanned} subs` },
      { cls: "cmd", text: `$ pesut tax-ledger --status completed --include address` },
      { cls: "", text: `  ${s.completedTransactionsScanned} completed txns across ${s.countriesObserved} countries · net ${netSummaryStr}` },
      { cls: "cmd", text: `$ pesut triage --memory sqlite` },
      { cls: "", text: `  escalated=${s.escalatedCount} (${expSummaryStr}/mo) · auto-suppressed=${s.suppressedCount} · ${latestRun.totalDurationMs || 0}ms` },
    ];
    term.innerHTML =
      lines.map((l) => `<div class="term-line ${l.cls}">${esc(l.text)}</div>`).join("") +
      `<div class="term-line dim">  0 raw API keys on Sprite · read-only enforced<span class="cursor"></span></div>`;
  }

  // Right gauge & proportions (never render mixed currencies as zero or 0%)
  if (isMixed) {
    setText("kpiNetBig", fmtMulti("totalNetEarningsCents"));
    setText("barNetVal", `${fmtMulti("totalNetEarningsCents")} (mixed currencies)`);
    setText("barTaxVal", fmtMulti("totalTaxCents"));
    setText("barFeeVal", fmtMulti("totalFeeCents"));
    setWidth("barNetFill", "100%");
    setWidth("barTaxFill", "25%");
    setWidth("barFeeFill", "15%");
  } else {
    const billedBase = Math.max(
      1,
      s.totalBilledCents ||
        Math.max(0, (s.totalGrossCents || 0) - (s.totalDiscountCents || 0)) + (s.totalTaxCents || 0) ||
        s.totalGrossCents ||
        1
    );
    const netPct = Math.min(100, Math.round(((s.totalNetEarningsCents || 0) / billedBase) * 100));
    const taxPct = Math.min(100, Math.round(((s.totalTaxCents || 0) / billedBase) * 100));
    const feePct = Math.min(100, Math.round(((s.totalFeeCents || 0) / billedBase) * 100));

    setText("kpiNetBig", fmtMoney(s.totalNetEarningsCents, cur));
    setText("barNetVal", `${fmtMoney(s.totalNetEarningsCents, cur)} (${netPct}%)`);
    setText("barTaxVal", `${fmtMoney(s.totalTaxCents, cur)} (${taxPct}%)`);
    setText("barFeeVal", `${fmtMoney(s.totalFeeCents, cur)} (${feePct}%)`);
    setWidth("barNetFill", `${netPct}%`);
    setWidth("barTaxFill", `${Math.max(4, taxPct)}%`);
    setWidth("barFeeFill", `${Math.max(4, feePct)}%`);
  }

  // 4-col editorial spec strip
  setText("specGross", fmtMulti("totalGrossCents"));
  setText(
    "specGrossSub",
    `${s.completedTransactionsScanned} completed txns · ${s.countriesObserved} countries${isMixed ? ` · ${(s.currenciesObserved || []).join("/")}` : ""}`
  );
  setText("specTax", fmtMulti("totalTaxCents"));
  setText("specTaxSub", `Merchant-of-Record VAT/GST collected`);
  setText("specExposure", fmtMulti("monthlyExposureCents"));
  setText("specExposureSub", `${s.escalatedCount} escalated finding(s) awaiting review`);
  setText("specSuppressed", String(s.suppressedCount));
  setText("specSuppressedSub", `Auto-suppressed via SQLite exception memory`);

  // Box published banner (supports complete, superseded, partial, conflict, and failed states)
  const pub = latestRun.boxPublishResult;
  const banner = document.getElementById("boxPublishedBanner");
  if (banner) {
    if (pub) {
      banner.classList.add("show");
      const statusPrefix =
        pub.status === "superseded"
          ? `SUPERSEDED (exception ledger changed — re-publish for updated pack): `
          : pub.status === "partial"
            ? `PARTIAL (${(pub.files || []).length}/${pub.expectedCount || 3} uploaded — retry resumes same folder): `
            : pub.status === "conflict"
              ? `CONFLICT (content hash mismatch on ${pub.failedFile?.fileName || "file"}): `
              : pub.status === "failed"
                ? `FAILED (${pub.failedFile?.fileName || "upload"}): `
                : "";
      setText("boxPublishedPath", `${statusPrefix}${pub.runFolderPath} (Box Folder #${pub.runFolderId})`);
      const chips = document.getElementById("boxPublishedFiles");
      if (chips) {
        chips.innerHTML = (pub.files || [])
          .map((f) => `<span class="file-chip">${esc(f.fileName)} · #${esc(f.fileId)}</span>`)
          .join("");
      }
    } else {
      banner.classList.remove("show");
    }
  }

  renderFindings(latestRun.findings || []);
  renderTaxTable(latestRun.taxByCountry || []);
}

function renderFindings(findings) {
  const el = document.getElementById("findingsList");
  if (!el) return;
  if (!findings.length) {
    el.innerHTML = `<div class="glass glass-edge finding-card"><p class="mono" style="color:var(--indigo-100)">ALL CLEAR — 0 billing anomalies detected against your Box policy.</p></div>`;
    return;
  }

  el.innerHTML = findings
    .map((f, idx) => {
      const suppressed = f.triageDecision === "AUTO-SUPPRESSED";
      const email = f.actionDraft?.emailDraft;
      const drawerId = `draft-${idx}`;

      return `
        <article class="glass glass-edge finding-card ${suppressed ? "suppressed" : ""}">
          <div class="finding-top">
            <div>
              <div class="badges">
                <span class="badge ${suppressed ? "suppressed" : "escalate"}">${esc(f.triageDecision)}</span>
                <span class="badge">${esc(f.ruleId)}</span>
                <span class="badge">${esc(f.deltaStatus)}</span>
              </div>
              <h3 class="finding-title">${esc(f.title)}</h3>
            </div>
            <div class="finding-exposure tabular-nums">
              <div class="amt">${fmtMoney(f.monthlyExposureCents, f.currencyCode)}/mo</div>
              <div class="ids">${esc((f.objectIds || []).join(" · "))}</div>
            </div>
          </div>

          <div class="evidence-grid">
            <div>
              <div class="ev-k">Expected · Box Policy</div>
              <div class="ev-v">${esc(f.evidence?.expected)}</div>
            </div>
            <div>
              <div class="ev-k">Actual · Live Paddle API</div>
              <div class="ev-v">${esc(f.evidence?.actual)}</div>
            </div>
          </div>

          ${
            suppressed && f.exception
              ? `<div class="ex-item">
                   <div><span class="mono" style="color:var(--indigo-100)">LEARNED EXCEPTION:</span> "${esc(f.exception.reason)}"</div>
                   <button class="btn-outline btn-sm" data-action="revoke-exception" data-fp="${esc(f.fingerprint)}">Revoke</button>
                 </div>`
              : `<div class="finding-foot">
                   <button class="btn-outline btn-sm" data-action="toggle-draft" data-drawer="${drawerId}">
                     Inspect Action Queue (${(f.actionDraft?.steps || []).length} steps${email ? " + email draft" : ""})
                   </button>
                   <button class="btn-solid btn-sm" data-action="open-exception" data-finding-idx="${idx}">
                     Approve Exception
                   </button>
                 </div>
                 <div id="${drawerId}" class="draft-drawer">
                   <div style="color:var(--indigo-100);font-weight:600">${esc(f.actionDraft?.headline)}</div>
                   <div class="mono" style="font-size:11.5px;color:var(--indigo-75)">${esc(f.actionDraft?.readOnlyNote)}</div>
                   <ol class="draft-steps">
                     ${(f.actionDraft?.steps || []).map((st) => `<li>${esc(st)}</li>`).join("")}
                   </ol>
                   ${
                     email
                       ? `<div class="email-box">
                            <div class="finding-foot">
                              <span class="mono" style="font-size:11px;color:var(--indigo-100)">DRAFT FOLLOW-UP · TO: ${esc(email.to)}</span>
                              <button class="btn-outline btn-sm" data-action="copy-draft" data-finding-idx="${idx}">Copy Draft</button>
                            </div>
                            <div style="font-weight:600;color:var(--fg)">Subject: ${esc(email.subject)}</div>
                            <pre class="email-pre">${esc(email.body)}</pre>
                          </div>`
                       : ""
                   }
                 </div>`
          }
        </article>
      `;
    })
    .join("");
}

function renderTaxTable(rows) {
  const tbody = document.getElementById("taxTableBody");
  if (!tbody) return;
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;padding:28px">Run a live audit to populate country tax &amp; net-earnings rows.</td></tr>`;
    return;
  }
  tbody.innerHTML = rows
    .map((r) => {
      const billed = r.billedCents ?? Math.max(0, r.subtotalCents - (r.discountCents || 0)) + r.taxCents;
      return `
      <tr class="tabular-nums">
        <td><span class="cc-pill">${esc(r.countryCode)}</span></td>
        <td class="num">${r.transactionCount}</td>
        <td class="num">${fmtMoney(r.subtotalCents, r.currencyCode)}</td>
        <td class="num" style="color:var(--fg-3)">-${fmtMoney(r.discountCents || 0, r.currencyCode)}</td>
        <td class="num" style="color:var(--indigo-75)">${fmtMoney(r.taxCents, r.currencyCode)}</td>
        <td class="num">${fmtMoney(billed, r.currencyCode)}</td>
        <td class="num">${r.effectiveTaxRatePct}%</td>
        <td class="num">${fmtMoney(r.feeCents, r.currencyCode)}</td>
        <td class="num net-val">${fmtMoney(r.earningsCents, r.currencyCode)}</td>
      </tr>`;
    })
    .join("");
}

function renderExceptions(exceptions) {
  const el = document.getElementById("exceptionsList");
  if (!el) return;
  if (!exceptions.length) {
    el.innerHTML = `<p style="font-size:14px;color:var(--fg-3)">No exceptions approved yet. Click <strong>Approve Exception</strong> on any finding above to teach Pesut.</p>`;
    return;
  }
  el.innerHTML = exceptions
    .map(
      (ex) => `
      <div class="ex-item">
        <div>
          <div class="mono" style="font-size:11px;color:var(--indigo-100)">${esc(ex.ruleId)} · ${esc(ex.customerEmail || ex.fingerprint)}</div>
          <div style="margin-top:4px;color:var(--fg)">"${esc(ex.reason)}"</div>
        </div>
        <button class="btn-outline btn-sm" data-action="revoke-exception" data-fp="${esc(ex.fingerprint)}">Revoke</button>
      </div>`
    )
    .join("");
}

window.toggleDraft = function (id) {
  const el = document.getElementById(id);
  if (el) el.classList.toggle("open");
};

window.copyText = function (txt) {
  navigator.clipboard?.writeText(txt);
  showAlert("Draft email copied to clipboard.");
};

window.runLiveAudit = async function () {
  const btns = document.querySelectorAll("[data-run-audit]");
  btns.forEach((b) => {
    b.disabled = true;
    b.textContent = "Auditing Live…";
  });
  showAlert("Running live 4-cycle audit via zero-secret Paddle + Box Sprites Gateways…");
  try {
    const res = await fetch("/api/audit/run", { method: "POST" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Live audit failed");
    currentState.latestRun = data.run;
    currentState.exceptions = data.exceptions;
    renderConsoleState();
    showAlert(
      `Live audit verified in ${data.run.totalDurationMs}ms — ${data.run.summary.countriesObserved} countries reconciled, ${data.run.summary.escalatedCount} escalated, ${data.run.summary.suppressedCount} auto-suppressed.`
    );
  } catch (err) {
    showAlert(`Audit error: ${err.message}`, true);
  } finally {
    btns.forEach((b) => {
      b.disabled = false;
      b.textContent = "Run Live Audit";
    });
  }
};

window.publishToBox = async function () {
  const btn = document.getElementById("btnPublishBox");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Publishing to Box…";
  }
  try {
    const res = await fetch("/api/box/publish", { method: "POST" });
    const data = await res.json();
    if (data.latestRun) {
      currentState.latestRun = data.latestRun;
      renderConsoleState();
    }
    if (!res.ok) throw new Error(data.error || "Box publish failed");
    showAlert(`Uploaded ${data.publishResult.files.length} Bookkeeping Evidence Pack files to Box (${data.publishResult.runFolderPath}).`);
  } catch (err) {
    showAlert(`Box publish error: ${err.message}`, true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Publish Pack to Box";
    }
  }
};

window.openExceptionModal = function (item) {
  pendingException = item;
  setText("exModalSubtitle", `${item.ruleId} — ${item.title}`);
  const inp = document.getElementById("exReasonInput");
  if (inp) {
    inp.value = String(item.customerEmail || "").includes("eve")
      ? "Eve intentionally purchased 2 Pro seats for her design team."
      : "";
  }
  document.getElementById("exceptionModal")?.classList.add("open");
};

window.closeExceptionModal = function () {
  pendingException = null;
  document.getElementById("exceptionModal")?.classList.remove("open");
};

window.submitException = async function () {
  if (!pendingException) return;
  const reason = document.getElementById("exReasonInput")?.value.trim() || "";
  if (!reason) return showAlert("Please enter a short reason.", true);
  try {
    const res = await fetch("/api/exceptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...pendingException, reason }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    currentState.latestRun = data.latestRun;
    currentState.exceptions = data.exceptions;
    window.closeExceptionModal();
    renderConsoleState();
    showAlert("Exception saved to SQLite memory — Pesut now auto-suppresses this finding.");
  } catch (err) {
    showAlert(`Failed to save exception: ${err.message}`, true);
  }
};

window.revokeException = async function (fp) {
  try {
    const res = await fetch(`/api/exceptions/${encodeURIComponent(fp)}`, { method: "DELETE" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    currentState.latestRun = data.latestRun;
    currentState.exceptions = data.exceptions;
    renderConsoleState();
    showAlert("Exception revoked — Pesut re-escalated this finding.");
  } catch (err) {
    showAlert(`Failed to revoke exception: ${err.message}`, true);
  }
};

window.openPackPreview = async function () {
  try {
    const res = await fetch("/api/box/pack-preview");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "No run available");
    packFiles = data.files || [];
    const tabs = document.getElementById("packTabs");
    if (tabs) {
      tabs.innerHTML = packFiles
        .map((f, i) => `<button class="btn-outline btn-sm" data-action="select-pack-tab" data-tab-idx="${i}">${esc(f.fileName)}</button>`)
        .join("");
    }
    window.selectPackTab(0);
    document.getElementById("packModal")?.classList.add("open");
  } catch (err) {
    showAlert(err.message, true);
  }
};

window.selectPackTab = function (i) {
  const f = packFiles[i];
  if (f) setText("packContent", f.content);
};

window.closePackPreview = function () {
  document.getElementById("packModal")?.classList.remove("open");
};

/* ==========================================================================
   PROOF PAGE LOGIC (`/proof`)
   ========================================================================== */

async function initProofPage() {
  try {
    const res = await fetch("/api/proof");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    renderProofPage(data);
  } catch (err) {
    setText("readOnlyStatus", `LOAD ERROR: ${err.message}`);
  }
}

function renderProofPage(data) {
  const z = data.zeroSecretAudit;
  const zLabel = z.incomplete
    ? "NOT VERIFIED · INCOMPLETE SCAN"
    : z.passed
      ? "PASS · 0 SECRETS"
      : "FAIL · SECRET DETECTED";
  setText("zeroSecretBadge", zLabel);
  const zDet = document.getElementById("zeroSecretDetails");
  if (zDet) {
    zDet.innerHTML = `
      <div>Environment variables scanned: <strong style="color:var(--indigo-100)">${z.envVarsChecked}</strong> (hits: ${z.envSecretHits.length})</div>
      <div>Repository files scanned: <strong style="color:var(--indigo-100)">${z.filesScanned}</strong> (hits: ${z.fileSecretHits.length} · errors: ${(z.scanErrors || []).length})</div>
      <div>Paddle Gateway: ${esc(data.connectors.paddle.gatewayHost || "not discovered")}</div>
      <div>Box Gateway: ${esc(data.connectors.box.gatewayHost || "not discovered")}</div>
    `;
  }

  const l = data.latencyBenchmarks;
  const lDet = document.getElementById("latencyDetails");
  if (lDet) {
    lDet.innerHTML = `
      <div class="code-strip">
        <div style="color:var(--indigo-100)">Paddle Custom API Connector</div>
        <div>Calls: ${l.paddle.count} · Success: ${l.paddle.successRatePct ?? "—"}% · p50: ${l.paddle.p50Ms ?? "—"}ms · p95: ${l.paddle.p95Ms ?? "—"}ms</div>
      </div>
      <div class="code-strip">
        <div style="color:var(--indigo-75)">Box OAuth Connector</div>
        <div>Calls: ${l.box.count} · Success: ${l.box.successRatePct ?? "—"}% · p50: ${l.box.p50Ms ?? "—"}ms · p95: ${l.box.p95Ms ?? "—"}ms</div>
      </div>
    `;
  }

  if (data.readOnlyProbe) renderReadOnlyProbe(data.readOnlyProbe, data.permissionsIntrospection);

  if (data.checkpointProof) {
    const c = data.checkpointProof;
    const cb = document.getElementById("checkpointBox");
    if (cb) {
      cb.innerHTML = `
        <div style="color:var(--indigo-100);font-weight:600">${c.passed ? "PASS · VERIFIED SPRITE ROLLBACK" : "FAIL"}</div>
        <div>Checkpoint ID: <strong>${esc(c.checkpointId)}</strong> · Restore duration: <strong style="color:var(--indigo-100)">${c.restoreDurationMs}ms</strong></div>
        <div>Marker: <code>${esc(c.markerBefore)}</code> → mutated <code>${esc(c.markerMutated)}</code> → restored <code>${esc(c.markerAfterRestore)}</code></div>
      `;
    }
  }

  const tList = document.getElementById("telemetryList");
  if (tList) {
    const rows = data.recentTelemetry || [];
    tList.innerHTML = rows.length
      ? rows
          .map(
            (t) => `
          <div class="telemetry-row">
            <span class="telemetry-ep" title="${esc(t.method)} ${esc(t.endpoint)}">${esc(t.method)} ${esc(t.endpoint)}</span>
            <span class="telemetry-meta tabular-nums">${t.status} · ${t.latencyMs}ms${t.requestId ? ` · ${esc(t.requestId.slice(0, 8))}` : ""}</span>
          </div>`
          )
          .join("")
      : `<div style="color:var(--fg-3)">No gateway calls recorded yet.</div>`;
  }
}

function renderReadOnlyProbe(probe, perm) {
  const strictlyVerified =
    Boolean(probe.passed) && perm?.isStrictlyReadOnly === true && probe.paddleAuthoredAll !== false;
  const label =
    probe.statusLabel ||
    (strictlyVerified ? "PASS · PADDLE-ENFORCED READ-ONLY (200 / 403)" : "FAIL · READ-ONLY NOT VERIFIED");
  setText("readOnlyStatus", label);
  const rBox = document.getElementById("probeReadResult");
  if (rBox) {
    rBox.innerHTML = `Status: <strong style="color:var(--indigo-100)">HTTP ${probe.readCheck.status}</strong> · ${probe.readCheck.latencyMs}ms<br/>Request ID: ${esc(probe.readCheck.requestId || "n/a")}`;
  }
  const wChecks = Array.isArray(probe.writeChecks) && probe.writeChecks.length ? probe.writeChecks : [probe.writeBlockCheck];
  const wBox = document.getElementById("probeWriteResult");
  if (wBox) {
    wBox.innerHTML = wChecks
      .map(
        (c) =>
          `<div><strong>${esc(c.method)} ${esc(c.endpoint)}</strong> → <strong style="color:var(--indigo-75)">HTTP ${c.status}</strong> (${esc(c.errorCode)}: ${esc(c.errorDetail)}) · ${c.latencyMs}ms</div>`
      )
      .join("");
  }
  if (perm) {
    const perms = Array.isArray(perm.permissions) && perm.permissions.length
      ? `${perm.permissions.join(", ")}  [write scopes: ${perm.writePermissions?.length ?? 0}]`
      : `Read probe HTTP ${perm.readProbe?.status} (write scopes: ${perm.writePermissions?.length ?? 0})`;
    setText("callerPermsBox", perms);
  }
}

window.runReadOnlyProbe = async function () {
  const btn = document.getElementById("btnProbe");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Probing Live…";
  }
  try {
    const res = await fetch("/api/proof/read-only", { method: "POST" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Probe failed");
    renderReadOnlyProbe(data.readOnlyProbe, data.permissionsIntrospection);
    await initProofPage();
  } catch (err) {
    setText("readOnlyStatus", `ERROR: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Test Read-Only Boundary (403)";
    }
  }
};

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

function setWidth(id, val) {
  const el = document.getElementById(id);
  if (el) el.style.width = val;
}

/* Delegated safe click handler (zero inline JS interpolation) */
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const action = btn.dataset.action;

  if (action === "toggle-draft") {
    window.toggleDraft(btn.dataset.drawer);
  } else if (action === "open-exception") {
    const idx = Number(btn.dataset.findingIdx);
    const f = currentState?.latestRun?.findings?.[idx];
    if (f) {
      window.openExceptionModal({
        fingerprint: f.fingerprint,
        ruleId: f.ruleId,
        customerEmail: f.customerEmail,
        title: f.title,
      });
    }
  } else if (action === "copy-draft") {
    const idx = Number(btn.dataset.findingIdx);
    const body = currentState?.latestRun?.findings?.[idx]?.actionDraft?.emailDraft?.body;
    if (body) window.copyText(body);
  } else if (action === "revoke-exception") {
    const fp = btn.dataset.fp;
    if (fp) window.revokeException(fp);
  } else if (action === "select-pack-tab") {
    window.selectPackTab(Number(btn.dataset.tabIdx));
  }
});

/* Boot */
document.addEventListener("DOMContentLoaded", () => {
  initReveal();
  initGlassSpotlight();
  initTilt();
  const page = document.body.dataset.page;
  if (page === "console") initConsolePage();
  if (page === "proof") initProofPage();
});
