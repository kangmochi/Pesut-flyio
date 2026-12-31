<p align="center">
  <img src="public/pesut-logo.jpg" alt="Pesut Logo" width="110" style="border-radius: 50%;" />
</p>

<h1 align="center">Pesut</h1>

<p align="center">
  <strong>Read-Only Personal SaaS Billing, Global Tax &amp; Net-Earnings Agent on Fly.io Sprites</strong><br/>
  Zero API keys on the Sprite · Live Paddle Billing (via <code>BillingAdapter</code>) · Two-Way Box Evidence Pack · Built for Fly.io Hack-mas 2026
</p>

<p align="center">
  <strong>Live Demo:</strong> <a href="https://pesut-catnx.sprites.app">https://pesut-catnx.sprites.app</a> ·
  <strong>Live Security &amp; Benchmark Proof:</strong> <a href="https://pesut-catnx.sprites.app/proof">https://pesut-catnx.sprites.app/proof</a>
</p>

---

## Why Pesut?

Solo SaaS founders and indie hackers using a Merchant of Record (**Paddle**) face silent billing leaks and bookkeeping headaches that default billing dashboards don't reconcile against their own pricing policies:

- **Duplicate active subscriptions** for the same customer email (across one or multiple customer records)
- **Expired / stuck promotional discounts** still renewing after policy cutoff dates
- **Zombie `past_due` subscriptions** lingering beyond grace windows
- **Multi-country digital tax, fees, and net earnings** scattered across completed transactions

**Pesut** is a deterministic, read-only personal agent running on a **Fly.io Sprite**. It holds **zero provider credentials** inside the VM, never auto-cancels or auto-refunds without human approval, and archives a **Bookkeeping-Ready Evidence Pack** directly into **Box**.

---

## Four Real Agentic Behaviors (0% AI Slop, 0% LLM Arithmetic)

1. **Observe & Reason Against Personal Policy:** Pulls live billing objects (`customers`, `subscriptions`, `discounts`, and `status=completed` `transactions` with `include=address`) through Fly.io's zero-secret gateway and evaluates them against your `/Billing-Policies/pricing-policy.json` stored in **Box**.
2. **Autonomous Triage:** Classifies every finding as `ESCALATE TO OWNER` or `AUTO-SUPPRESSED` based on your learned exception ledger, tracking delta status (`NEW`, `PERSISTING`, `RESOLVED`, `SUPPRESSED`) across runs.
3. **Human-in-the-Loop Action Queue:** Because Pesut is locked strictly **read-only** (`HTTP 403` on write/refund mutations), it drafts concrete remediation checklists and ready-to-send customer follow-up emails for owner approval.
4. **Persistent Learning / Memory:** Approving or dismissing an exception persists in local **SQLite** inside the Sprite and automatically suppresses matching findings on subsequent live audits.

---

## Architecture

```mermaid
flowchart LR
    U["Owner / Judge Browser"] -->|"HTTPS Public URL"| S["Fly.io Sprite: pesut\n(Zero-Dep Node.js + SQLite + Checkpoint)"]
    S -->|"BillingAdapter Interface\n(PaddleAdapter Active)"| GW1["Fly.io Custom API Connector\n(Paddle Read-Only Key)"]
    GW1 -->|"GET 200 OK\nPOST /adjustments 403"| PD["sandbox-api.paddle.com\n(1:1 Paddle Billing API)"]
    S -->|"Zero-Secret Gateway\n(Download & Upload Only)"| GW2["Fly.io Box Connector\n(OAuth)"]
    GW2 --> BX1["Box: /Billing-Policies/\npricing-policy.json"]
    GW2 --> BX2["Box: /Billing-Audits/pesut-<runId>-<digest>/\naudit-report.md + findings.csv + evidence.json"]
```

- **Provider-Neutral `BillingAdapter`:** Core audit rules, tax reconciliation, exception learning, and evidence pack generation operate on normalized models (`src/adapters/base.mjs`). `PaddleAdapter` (`src/adapters/paddle.mjs`) is active live via Fly.io's `Custom API` connector; swapping `sandbox-api.paddle.com` + key to live Paddle requires zero code changes.
- **Two-Way Box Contract:** Uses strictly supported native Box connector operations (list, download, create folder, upload new files), with content-addressed folders and remote SHA-1 verification, avoiding fragile dependence on Shared Links, Comments, or Webhooks.

---

## Security & `/proof` Verification

Visit **`/proof`** on the live Sprite to inspect verifiable evidence:

- **Zero-Secret Sprite Audit:** Scans environment variables and repository source files (`0` raw keys/tokens on the Sprite).
- **Live Read-Only Boundary Test:** Executes `GET /transactions?per_page=1` (**`200 OK`**) alongside a simulated refund `POST /adjustments` (**`403 Forbidden`**) through the Sprites gateway.
- **Paddle Server-Side Permission Introspection:** Queries `caller.permissions` directly from Paddle to confirm zero `.write` scopes.
- **Connector Latency & Sprite Checkpoint Proof:** Reports p50/p95 latencies, real gateway request IDs, and Sprite `checkpoint` / `restore` rollback duration.

### Verified Live Benchmarks (Measured on Sprite `pesut`)

| Verification Check | Result | Measured Evidence |
| --- | --- | --- |
| **Zero-Secret Sprite Audit** | **PASS** | `0` secret hits and `0` scan errors across `21` Sprite environment variables & `22` repository files (fail-closed on symlinks) |
| **Paddle Server Permission Introspection (`GET /`)** | **PASS** | `caller.permissions`: 26 `.read` scopes, **`0` `.write` scopes** |
| **Read-Only Boundary Enforcement** | **PASS** | `GET /transactions?include=address` → **`200 OK`**; `POST /customers` & `POST /adjustments` (refund) → **`403 Forbidden`** (strict Paddle JSON error envelope verified) |
| **End-to-End Live Agent Audit (Schema v3)** | **PASS** | 6 completed transactions across 4 countries (US/SG/GB/DE): `$353.59` gross, `-$41.60` discounts, `+$32.51` tax, `$344.50` billed, `$20.23` fees, **`$291.76` net (`85%`)** |
| **Two-Way Box Contract** | **PASS** | Read `/Billing-Policies/pricing-policy.json` (`501B`); uploaded SHA-1-verified 3-file Bookkeeping Evidence Pack (`audit-report.md`, `findings.csv`, `evidence.json`) with idempotent retries |
| **Sprite Checkpoint / Restore Rollback** | **PASS** | Checkpoint `v1` restored mutated marker file in **`3,063ms`** |
| **Deterministic Unit & Regression Suite** | **PASS** | `13/13` tests passing (`npm test`) covering adjusted totals, multi-currency isolation, cycle/seat math, fail-closed pagination, symlink secret audit, and Box SHA-1 conflict checks |

> **Production Parity:** Pesut connects directly to Paddle's real API (`sandbox-api.paddle.com`) through Fly.io's `Custom API` connector with zero hardcoded mock data. Pointing the Fly.io connector to `https://api.paddle.com` with a live read-only key switches Pesut to live production with **zero code changes**.

---

## Required Scopes & Connectors (Configured in Fly.io Dashboard)

1. **Box Connector (OAuth):** Scoped to Sprite name prefix `pesut`. Expects `/Billing-Policies/pricing-policy.json` (see `samples/pricing-policy.json`) and writes packs to `/Billing-Audits/`.
2. **Custom API Connector (`paddle`):**
   - Base API URL: `https://sandbox-api.paddle.com`
   - Scoped to Sprite name prefix `pesut`
   - Read-only Paddle Sandbox API key permissions: `customer.read`, `subscription.read`, `transaction.read`, `discount.read`, `adjustment.read`, `address.read`, `product.read`, `price.read` (**zero `.write` scopes**).

---

## Local Development & Verification

Requires **Node.js >= 20** (zero external npm dependencies; uses built-in `node:sqlite` on Node 22.5+ with automatic JSON fallback):

```bash
# Run deterministic unit tests + zero-secret repository audit
npm test

# Start local server (http://localhost:8080)
npm start
```

### Deploying to a Fly.io Sprite

```bash
# Create Sprite and register persistent HTTP service
fly sprites create --skip-console pesut
fly sprites exec -s pesut -- git clone https://github.com/kangmochi/Pesut-flyio.git /home/sprite/pesut
fly sprites exec -s pesut -- bash -c "cd /home/sprite/pesut && node scripts/smoke_test.mjs"
fly sprites exec -s pesut -- sprite-env service register http --port 8080 --protocol http --cwd /home/sprite/pesut -- node /home/sprite/pesut/src/server.mjs
fly sprites url -s pesut
```

---

## License

MIT (see [LICENSE](LICENSE)).
