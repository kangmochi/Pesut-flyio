import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { discoverConnectors } from "./gateway/discovery.mjs";
import { PaddleAdapter } from "./adapters/paddle.mjs";
import { BoxClient } from "./box/client.mjs";
import { AgentStore } from "./agent/store.mjs";
import { runPesutAudit } from "./agent/engine.mjs";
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

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) throw new Error("Payload too large");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendFile(res, filePath, contentType) {
  try {
    const data = fs.readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": contentType.startsWith("image/") ? "public, max-age=3600" : "no-store",
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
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
  const updated = {
    ...run,
    findings,
    summary: {
      ...run.summary,
      escalatedCount: escalated.length,
      suppressedCount: suppressed.length,
      monthlyExposureCents: escalated.reduce((a, f) => a + (f.monthlyExposureCents || 0), 0),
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
      return sendJson(res, 200, {
        service: "pesut",
        storageMode: store.mode,
        connectors: sanitizeConnectors(connectors),
        latestRun,
        recentRuns: store.listRuns(8),
        exceptions: store.listExceptions(),
        actionLogs: store.listActionLogs(12),
      });
    }

    // API: Execute LIVE 4-Cycle Agent Audit (Paddle Sandbox + Box Policy + SQLite Memory)
    if (method === "POST" && pathname === "/api/audit/run") {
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
    }

    // API: Approve Exception / Dismiss with Reason (Persistent Learning)
    if (method === "POST" && pathname === "/api/exceptions") {
      const body = await readJsonBody(req);
      if (!body.fingerprint || !body.ruleId || !body.reason) {
        return sendJson(res, 400, { error: "fingerprint, ruleId, and reason are required." });
      }
      const saved = store.upsertException({
        fingerprint: String(body.fingerprint),
        ruleId: String(body.ruleId),
        customerEmail: String(body.customerEmail || ""),
        decision: String(body.decision || "APPROVED_EXCEPTION"),
        reason: String(body.reason).trim().slice(0, 300),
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
      const fp = decodeURIComponent(pathname.slice("/api/exceptions/".length));
      if (!fp) return sendJson(res, 400, { error: "fingerprint required" });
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

    // API: Publish Bookkeeping Evidence Pack live to Box (/Billing-Audits/<timestamp>/)
    if (method === "POST" && pathname === "/api/box/publish") {
      const latestRun = store.getLatestRun();
      if (!latestRun) {
        return sendJson(res, 400, { error: "No audit run available to publish. Run a live audit first." });
      }
      const { box } = await getClients(false);
      if (!box.isConfigured()) {
        return sendJson(res, 503, { error: "Box Sprites connector not configured or discovered." });
      }

      const files = buildEvidencePack(latestRun);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 16);
      const runFolderName = `pesut-${stamp}`;

      const publishResult = await box.publishAuditPack({
        rootFolderName: "Billing-Audits",
        runFolderName,
        files,
      });

      latestRun.boxPublishResult = publishResult;
      latestRun.telemetry = [...(latestRun.telemetry || []), ...(publishResult.telemetry || [])];
      store.saveAuditRun(latestRun);
      store.logAction("BOX_PACK_PUBLISHED", latestRun.runId, {
        runFolderPath: publishResult.runFolderPath,
        fileIds: publishResult.files.map((f) => ({ name: f.fileName, id: f.fileId })),
      });

      return sendJson(res, 200, {
        ok: true,
        publishResult,
        latestRun,
      });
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
      const { paddle } = await getClients(true);
      if (!paddle.isConfigured()) {
        return sendJson(res, 503, { error: "Paddle Sprites Custom API connector not configured." });
      }

      const latestRun = store.getLatestRun();
      const realTransactionId = latestRun?.taxByCountry?.[0]?.transactionIds?.[0] || null;
      const [permissionsIntrospection, readOnlyProbe] = await Promise.all([
        paddle.introspectPermissions(),
        paddle.probeBlockedWrite({ realTransactionId }),
      ]);

      const cached = store.getMeta("proof_cache") || {};
      cached.permissionsIntrospection = permissionsIntrospection;
      cached.readOnlyProbe = readOnlyProbe;
      cached.updatedAt = new Date().toISOString();
      store.setMeta("proof_cache", cached);

      store.logAction("PROOF_READ_ONLY_TEST", null, {
        passed: readOnlyProbe.passed,
        readStatus: readOnlyProbe.readCheck.status,
        writeStatus: readOnlyProbe.writeBlockCheck.status,
      });

      return sendJson(res, 200, {
        ok: true,
        permissionsIntrospection,
        readOnlyProbe,
      });
    }

    // API: Record external Sprite checkpoint/restore benchmark result
    if (method === "POST" && pathname === "/api/proof/checkpoint") {
      const body = await readJsonBody(req);
      const record = {
        verifiedAt: new Date().toISOString(),
        checkpointId: String(body.checkpointId || ""),
        markerBefore: String(body.markerBefore || ""),
        markerMutated: String(body.markerMutated || ""),
        markerAfterRestore: String(body.markerAfterRestore || ""),
        restoreDurationMs: Number(body.restoreDurationMs || 0),
        passed: Boolean(body.passed),
      };
      store.setMeta("checkpoint_proof", record);
      return sendJson(res, 200, { ok: true, checkpointProof: record });
    }

    return sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
  } catch (err) {
    console.error(`[Pesut Error] ${method} ${pathname}:`, err);
    return sendJson(res, 500, {
      error: err?.message || "Internal server error",
    });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Pesut 🐬 listening on http://${HOST}:${PORT} (storage: ${store.mode})`);
});
