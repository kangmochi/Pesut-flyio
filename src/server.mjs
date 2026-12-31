import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { discoverConnectors } from "./gateway/discovery.mjs";
import { PaddleAdapter } from "./adapters/paddle.mjs";
import { BoxClient } from "./box/client.mjs";
import { AgentStore } from "./agent/store.mjs";
import { runPesutAudit, isValidRunSchema } from "./agent/engine.mjs";
import { buildEvidencePack } from "./agent/pack.mjs";
import { runZeroSecretAudit, summarizeLatency } from "./agent/proof.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");
const DATA_DIR = process.env.PESUT_DATA_DIR || path.join(PROJECT_ROOT, "data");
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";

const store = new AgentStore(DATA_DIR);
await store.init();

let cachedConnectors = null;

async function getClients(forceRefresh = false) {
  if (!cachedConnectors || forceRefresh) {
    cachedConnectors = await discoverConnectors();
  }
  const paddle = new PaddleAdapter({ gatewayBaseUrl: cachedConnectors.paddle.url });
  const box = new BoxClient({
    gatewayBaseUrl: cachedConnectors.box.url,
    uploadBaseUrl: cachedConnectors.boxUploadUrl,
  });
  return { connectors: cachedConnectors, paddle, box };
}

function sanitizeConnectors(connectors) {
  return {
    paddle: {
      configured: Boolean(connectors?.paddle?.url),
      source: connectors?.paddle?.source || null,
      connectorId: connectors?.paddle?.id || null,
      gatewayHost: safeHost(connectors?.paddle?.url),
    },
    box: {
      configured: Boolean(connectors?.box?.url),
      source: connectors?.box?.source || null,
      connectorId: connectors?.box?.id || null,
      gatewayHost: safeHost(connectors?.box?.url),
    },
  };
}

function safeHost(rawUrl) {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return null;
  }
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Per-IP sliding-window rate limiter for mutating POST/DELETE endpoints (25 req / 60s)
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_MUTATIONS = 25;
const mutationBuckets = new Map();

function getClientIp(req) {
  const flyIp = req.headers["fly-client-ip"];
  if (flyIp) return String(flyIp).trim();
  const xff = req.headers["x-forwarded-for"];
  if (xff) return String(xff).split(",")[0].trim();
  return req.socket?.remoteAddress || "unknown";
}

function checkMutationRateLimit(req) {
  const now = Date.now();
  if (mutationBuckets.size > 500) {
    for (const [k, stamps] of mutationBuckets.entries()) {
      const kept = stamps.filter((t) => now - t < RATE_WINDOW_MS);
      if (kept.length) mutationBuckets.set(k, kept);
      else mutationBuckets.delete(k);
    }
  }
  const ip = getClientIp(req);
  const stamps = (mutationBuckets.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (stamps.length >= RATE_MAX_MUTATIONS) {
    mutationBuckets.set(ip, stamps);
    return false;
  }
  stamps.push(now);
  mutationBuckets.set(ip, stamps);
  return true;
}

function isDirectLoopback(req) {
  const remote = req.socket?.remoteAddress || "";
  const isLoop = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const hasProxyHeader = Boolean(
    req.headers["x-forwarded-for"] || req.headers["fly-client-ip"] || req.headers["x-real-ip"]
  );
  return isLoop && !hasProxyHeader;
}

let inFlightAudit = false;
let inFlightPublish = false;
let inFlightProbe = false;

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) throw new HttpError(413, "Payload too large (max 1 MiB).");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(400, "JSON body must be an object.");
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "Malformed JSON request body.");
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendFile(res, filePath, contentType) {
  try {
    const data = fs.readFileSync(filePath);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": contentType,
      "Cache-Control": contentType.startsWith("image/") ? "public, max-age=3600" : "no-store",
    });
    res.end(data);
  } catch {
    res.writeHead(404, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  }
}

/**
 * Re-applies current SQLite exception ledger onto the latest cached run
 * so approving/revoking an exception reflects immediately without faking Paddle data.
 */
function reapplyExceptionsToRun(run) {
  if (!run) return null;
  const exMap = store.getExceptionMap();
  const findings = (run.findings || []).map((f) => {
    const ex = exMap.get(f.fingerprint) || null;
    const isSuppressed = Boolean(ex);
    return {
      ...f,
      triageDecision: isSuppressed ? "AUTO-SUPPRESSED" : "ESCALATE TO OWNER",
      deltaStatus: isSuppressed ? "SUPPRESSED" : f.deltaStatus === "SUPPRESSED" ? "PERSISTING" : f.deltaStatus,
      exception: ex,
    };
  });
  const escalated = findings.filter((f) => f.triageDecision === "ESCALATE TO OWNER");
  const suppressed = findings.filter((f) => f.triageDecision === "AUTO-SUPPRESSED");
  const byCurrency = Array.isArray(run.summary?.byCurrency)
    ? run.summary.byCurrency.map((b) => ({
        ...b,
        monthlyExposureCents: escalated
          .filter((f) => (f.currencyCode || "USD").toUpperCase() === b.currencyCode)
          .reduce((a, f) => a + (f.monthlyExposureCents || 0), 0),
      }))
    : undefined;
  const updated = {
    ...run,
    findings,
    // Mark any prior Box publish superseded whenever exception triage changes pack content
    boxPublishResult: run.boxPublishResult
      ? {
          ...run.boxPublishResult,
          status: "superseded",
          supersededAt: new Date().toISOString(),
          supersededReason: "Exception ledger changed after publish; re-publish to archive updated pack.",
        }
      : null,
    summary: {
      ...run.summary,
      escalatedCount: escalated.length,
      suppressedCount: suppressed.length,
      monthlyExposureCents: run.summary?.mixedCurrencies
        ? null
        : escalated.reduce((a, f) => a + (f.monthlyExposureCents || 0), 0),
      ...(byCurrency ? { byCurrency } : {}),
    },
  };
  store.saveAuditRun(updated);
  return updated;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;
  const method = req.method || "GET";

  try {
    // Rate-limit mutating requests on public endpoints
    if ((method === "POST" || method === "DELETE") && !isDirectLoopback(req) && !checkMutationRateLimit(req)) {
      return sendJson(res, 429, { error: "Rate limit exceeded. Please wait a moment and try again." });
    }

    // Health check
    if (method === "GET" && pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        service: "pesut",
        storageMode: store.mode,
        timestamp: new Date().toISOString(),
      });
    }

    // Static pages, assets & logo
    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      return sendFile(res, path.join(PUBLIC_DIR, "index.html"), "text/html; charset=utf-8");
    }
    if (method === "GET" && (pathname === "/proof" || pathname === "/proof.html")) {
      return sendFile(res, path.join(PUBLIC_DIR, "proof.html"), "text/html; charset=utf-8");
    }
    if (method === "GET" && pathname === "/styles.css") {
      return sendFile(res, path.join(PUBLIC_DIR, "styles.css"), "text/css; charset=utf-8");
    }
    if (method === "GET" && pathname === "/app.js") {
      return sendFile(res, path.join(PUBLIC_DIR, "app.js"), "application/javascript; charset=utf-8");
    }
    if (method === "GET" && pathname === "/pesut-logo.jpg") {
      return sendFile(res, path.join(PUBLIC_DIR, "pesut-logo.jpg"), "image/jpeg");
    }

    // API: Get current agent state (instant cached view < 20ms)
    if (method === "GET" && pathname === "/api/state") {
      const { connectors } = await getClients(false);
      const latestRun = store.getLatestRun();
      const latestRunStale = Boolean(latestRun && !isValidRunSchema(latestRun));
      return sendJson(res, 200, {
        service: "pesut",
        storageMode: store.mode,
        connectors: sanitizeConnectors(connectors),
        latestRun,
        latestRunStale,
        recentRuns: store.listRuns(8),
        exceptions: store.listExceptions(),
        actionLogs: store.listActionLogs(12),
      });
    }

    // API: Execute LIVE 4-Cycle Agent Audit (Paddle Sandbox + Box Policy + SQLite Memory)
    if (method === "POST" && pathname === "/api/audit/run") {
      if (inFlightAudit) {
        return sendJson(res, 409, { error: "A live audit is already in progress. Please wait a moment." });
      }
      inFlightAudit = true;
      try {
        const { connectors, paddle, box } = await getClients(true);
        if (!paddle.isConfigured()) {
          return sendJson(res, 503, {
            error: "Paddle Sprites Custom API connector not discovered.",
            hint: "Ensure the `paddle` Custom API connector is granted to Sprite prefix `pesut` or set PESUT_PADDLE_GATEWAY_URL.",
            connectors: sanitizeConnectors(connectors),
          });
        }
        if (!box.isConfigured()) {
          return sendJson(res, 503, {
            error: "Box Sprites OAuth connector not discovered.",
            hint: "Ensure the `box` OAuth connector is granted to Sprite prefix `pesut` or set PESUT_BOX_GATEWAY_URL.",
            connectors: sanitizeConnectors(connectors),
          });
        }

        const started = performance.now();
        const [snapshot, boxPolicyRes] = await Promise.all([
          paddle.fetchSnapshot(),
          box.fetchPricingPolicy(),
        ]);

        const previousRun = store.getLatestRun();
        const exceptionMap = store.getExceptionMap();
        const run = runPesutAudit({
          snapshot,
          policy: boxPolicyRes.policy,
          policyMeta: boxPolicyRes.meta,
          previousRun,
          exceptionMap,
        });

        run.telemetry = [...(snapshot.telemetry || []), ...(boxPolicyRes.telemetry || [])];
        run.totalDurationMs = Math.round(performance.now() - started);

        store.saveAuditRun(run);
        store.logAction("LIVE_AUDIT_RUN", run.runId, {
          durationMs: run.totalDurationMs,
          escalatedCount: run.summary.escalatedCount,
          suppressedCount: run.summary.suppressedCount,
          completedTxns: run.summary.completedTransactionsScanned,
        });

        return sendJson(res, 200, {
          ok: true,
          run,
          exceptions: store.listExceptions(),
          recentRuns: store.listRuns(8),
        });
      } finally {
        inFlightAudit = false;
      }
    }

    // API: Approve Exception / Dismiss with Reason (Persistent Learning)
    if (method === "POST" && pathname === "/api/exceptions") {
      const body = await readJsonBody(req);
      const fingerprint = String(body.fingerprint || "").trim();
      const ruleId = String(body.ruleId || "").trim();
      const reason = String(body.reason || "").trim().slice(0, 300);
      const customerEmail = String(body.customerEmail || "").trim().slice(0, 160);
      const rawDecision = String(body.decision || "APPROVED_EXCEPTION").trim();
      const decision = ["APPROVED_EXCEPTION", "DISMISSED"].includes(rawDecision)
        ? rawDecision
        : "APPROVED_EXCEPTION";

      if (!fingerprint || !ruleId || !reason) {
        return sendJson(res, 400, { error: "fingerprint, ruleId, and reason are required." });
      }
      if (!/^[a-zA-Z0-9_-]{4,64}$/.test(fingerprint) || !/^[A-Z0-9_-]{2,64}$/.test(ruleId)) {
        return sendJson(res, 400, { error: "Invalid fingerprint or ruleId format." });
      }

      const saved = store.upsertException({
        fingerprint,
        ruleId,
        customerEmail,
        decision,
        reason,
      });
      const updatedRun = reapplyExceptionsToRun(store.getLatestRun());
      return sendJson(res, 200, {
        ok: true,
        exception: saved,
        latestRun: updatedRun,
        exceptions: store.listExceptions(),
      });
    }

    // API: Revoke Exception
    if (method === "DELETE" && pathname.startsWith("/api/exceptions/")) {
      let fp = "";
      try {
        fp = decodeURIComponent(pathname.slice("/api/exceptions/".length)).trim();
      } catch {
        return sendJson(res, 400, { error: "Malformed exception fingerprint encoding." });
      }
      if (!fp || !/^[a-zA-Z0-9_-]{4,64}$/.test(fp)) {
        return sendJson(res, 400, { error: "Valid fingerprint required." });
      }
      store.revokeException(fp);
      const updatedRun = reapplyExceptionsToRun(store.getLatestRun());
      return sendJson(res, 200, {
        ok: true,
        revoked: fp,
        latestRun: updatedRun,
        exceptions: store.listExceptions(),
      });
    }

    // API: Preview generated Bookkeeping Evidence Pack (3 files)
    if (method === "GET" && pathname === "/api/box/pack-preview") {
      const latestRun = store.getLatestRun();
      if (!latestRun) {
        return sendJson(res, 404, { error: "No audit run available yet. Run a live audit first." });
      }
      if (!isValidRunSchema(latestRun)) {
        return sendJson(res, 409, {
          error: "Cached audit run uses an outdated schema without complete discount/billed totals. Click 'Run Live Audit' to generate a fresh bookkeeping pack.",
          staleRunId: latestRun.runId,
        });
      }
      const files = buildEvidencePack(latestRun);
      return sendJson(res, 200, {
        runId: latestRun.runId,
        files: files.map((f) => ({
          fileName: f.fileName,
          contentType: f.contentType,
          sizeBytes: Buffer.byteLength(f.content, "utf8"),
          content: f.content,
        })),
      });
    }

    // API: Publish Bookkeeping Evidence Pack live to Box (/Billing-Audits/<runId>/)
    if (method === "POST" && pathname === "/api/box/publish") {
      if (inFlightPublish) {
        return sendJson(res, 409, { error: "A Box evidence-pack upload is already in progress." });
      }
      inFlightPublish = true;
      try {
        const latestRun = store.getLatestRun();
        if (!latestRun) {
          return sendJson(res, 400, { error: "No audit run available to publish. Run a live audit first." });
        }
        if (!isValidRunSchema(latestRun)) {
          return sendJson(res, 409, {
            error: "Cached audit run uses an outdated schema. Click 'Run Live Audit' first before publishing to Box.",
            staleRunId: latestRun.runId,
          });
        }
        const { box } = await getClients(false);
        if (!box.isConfigured()) {
          return sendJson(res, 503, { error: "Box Sprites connector not configured or discovered." });
        }

        const files = buildEvidencePack(latestRun);
        // Content-addressed folder per run + pack hash: identical retries reuse verified files
        // idempotently, while changed pack content (e.g. after exception triage) writes cleanly
        // to a fresh content-addressed folder and never certifies stale Box content.
        const packDigest = crypto
          .createHash("sha256")
          .update(files.map((f) => `${f.fileName}:${f.content}`).join("\n---\n"), "utf8")
          .digest("hex")
          .slice(0, 8);
        const runFolderName = `pesut-${latestRun.runId}-${packDigest}`;

        try {
          const publishResult = await box.publishAuditPack({
            rootFolderName: "Billing-Audits",
            runFolderName,
            files,
          });
          publishResult.packDigest = packDigest;

          latestRun.boxPublishResult = publishResult;
          latestRun.telemetry = [...(latestRun.telemetry || []), ...(publishResult.telemetry || [])];
          store.saveAuditRun(latestRun);
          store.logAction("BOX_PACK_PUBLISHED", latestRun.runId, {
            status: publishResult.status,
            packDigest,
            runFolderPath: publishResult.runFolderPath,
            fileIds: publishResult.files.map((f) => ({ name: f.fileName, id: f.fileId })),
          });

          return sendJson(res, 200, {
            ok: true,
            publishResult,
            latestRun,
          });
        } catch (err) {
          if (err?.partialResult) {
            err.partialResult.packDigest = packDigest;
            latestRun.boxPublishResult = err.partialResult;
            latestRun.telemetry = [...(latestRun.telemetry || []), ...(err.partialResult.telemetry || [])];
            store.saveAuditRun(latestRun);
            store.logAction("BOX_PACK_PARTIAL_OR_FAILED", latestRun.runId, {
              status: err.partialResult.status,
              packDigest,
              runFolderPath: err.partialResult.runFolderPath,
              uploadedCount: err.partialResult.files.length,
              failedFile: err.partialResult.failedFile,
            });
            const httpStatus = err.statusCode === 409 ? 409 : 502;
            return sendJson(res, httpStatus, {
              ok: false,
              error: `Box publish ${err.partialResult.status}: uploaded ${err.partialResult.files.length}/${err.partialResult.expectedCount} files before failing on ${err.partialResult.failedFile?.fileName}.`,
              publishResult: err.partialResult,
              latestRun,
            });
          }
          throw err;
        }
      } finally {
        inFlightPublish = false;
      }
    }

    // API: Get `/proof` security & benchmark evidence
    if (method === "GET" && pathname === "/api/proof") {
      const { connectors } = await getClients(false);
      const zeroSecret = runZeroSecretAudit(PROJECT_ROOT);
      const latestRun = store.getLatestRun();
      const latency = summarizeLatency(latestRun?.telemetry || []);
      const savedProof = store.getMeta("proof_cache") || {};
      const checkpointProof = store.getMeta("checkpoint_proof") || null;

      return sendJson(res, 200, {
        service: "pesut",
        generatedAt: new Date().toISOString(),
        storageMode: store.mode,
        connectors: sanitizeConnectors(connectors),
        zeroSecretAudit: zeroSecret,
        latencyBenchmarks: latency,
        readOnlyProbe: savedProof.readOnlyProbe || null,
        permissionsIntrospection: savedProof.permissionsIntrospection || null,
        checkpointProof,
        recentTelemetry: (latestRun?.telemetry || []).slice(0, 20),
      });
    }

    // API: Run LIVE Read-Only Boundary Proof (caller.permissions + GET 200 vs POST /adjustments 403)
    if (method === "POST" && pathname === "/api/proof/read-only") {
      if (inFlightProbe) {
        return sendJson(res, 409, { error: "Read-only boundary probe is already running." });
      }
      inFlightProbe = true;
      try {
        const { paddle } = await getClients(true);
        if (!paddle.isConfigured()) {
          return sendJson(res, 503, { error: "Paddle Sprites Custom API connector not configured." });
        }

        const latestRun = store.getLatestRun();
        const realTransactionId = latestRun?.taxByCountry?.[0]?.transactionIds?.[0] || null;
        const [permissionsIntrospection, rawProbe] = await Promise.all([
          paddle.introspectPermissions(),
          paddle.probeBlockedWrite({ realTransactionId }),
        ]);

        // Fail closed: PASS requires BOTH server-verified zero write scopes AND Paddle-authored 403 Forbidden
        const scopesStrictlyReadOnly = permissionsIntrospection.isStrictlyReadOnly === true;
        const readOk = rawProbe.readCheck?.status === 200;
        const paddleAuthored403 = rawProbe.paddleAuthoredAll === true;
        const strictlyPassed = scopesStrictlyReadOnly && readOk && paddleAuthored403;

        let statusLabel = "FAIL · READ-ONLY BOUNDARY NOT VERIFIED";
        if (strictlyPassed) {
          statusLabel = "PASS · PADDLE-ENFORCED READ-ONLY (200 / 403)";
        } else if (!scopesStrictlyReadOnly) {
          statusLabel = "FAIL · WRITE SCOPES PRESENT OR UNVERIFIED";
        } else if (rawProbe.http403All && !paddleAuthored403) {
          statusLabel = "403 OBSERVED · UPSTREAM ORIGIN UNVERIFIED";
        }

        const readOnlyProbe = {
          ...rawProbe,
          scopesStrictlyReadOnly,
          passed: strictlyPassed,
          statusLabel,
        };

        const cached = store.getMeta("proof_cache") || {};
        cached.permissionsIntrospection = permissionsIntrospection;
        cached.readOnlyProbe = readOnlyProbe;
        cached.updatedAt = new Date().toISOString();
        store.setMeta("proof_cache", cached);

        store.logAction("PROOF_READ_ONLY_TEST", null, {
          passed: readOnlyProbe.passed,
          scopesStrictlyReadOnly,
          paddleAuthored403,
          readStatus: readOnlyProbe.readCheck.status,
          writeStatus: readOnlyProbe.writeBlockCheck.status,
        });

        return sendJson(res, 200, {
          ok: true,
          permissionsIntrospection,
          readOnlyProbe,
        });
      } finally {
        inFlightProbe = false;
      }
    }

    // API: Record external Sprite checkpoint/restore benchmark result (strictly loopback-only)
    if (method === "POST" && pathname === "/api/proof/checkpoint") {
      if (!isDirectLoopback(req)) {
        return sendJson(res, 403, {
          error: "Forbidden: checkpoint benchmark recording is restricted to local Sprite loopback execution.",
        });
      }
      const body = await readJsonBody(req);
      const record = {
        verifiedAt: new Date().toISOString(),
        checkpointId: String(body.checkpointId || "").slice(0, 64),
        markerBefore: String(body.markerBefore || "").slice(0, 128),
        markerMutated: String(body.markerMutated || "").slice(0, 128),
        markerAfterRestore: String(body.markerAfterRestore || "").slice(0, 128),
        restoreDurationMs: Number(body.restoreDurationMs || 0),
        passed: Boolean(body.passed),
      };
      store.setMeta("checkpoint_proof", record);
      return sendJson(res, 200, { ok: true, checkpointProof: record });
    }

    return sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
  } catch (err) {
    if (err instanceof HttpError) {
      return sendJson(res, err.status, { error: err.message });
    }
    console.error(`[Pesut Error] ${method} ${pathname}:`, err);
    return sendJson(res, 500, {
      error: "Internal server error while processing request.",
    });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Pesut 🐬 listening on http://${HOST}:${PORT} (storage: ${store.mode})`);
});
