#!/usr/bin/env node
/**
 * Pesut Fase 0 Fail-Fast Smoke Test
 * Run INSIDE the Fly.io `pesut` Sprite to verify:
 * 1. Zero raw API keys in Sprite environment/files
 * 2. Connector gateway discovery (`paddle` Custom API + `box` OAuth)
 * 3. Paddle Read-Only probe: GET /transactions?include=address -> 200 OK
 * 4. Paddle Write-Block probe: POST /adjustments -> 403 Forbidden
 * 5. Paddle caller.permissions introspection
 * 6. Box read `/Billing-Policies/pricing-policy.json` -> 200 OK
 * 7. Box upload small smoke artifact to `/Billing-Audits/` -> 201 Created
 */
import { discoverConnectors } from "../src/gateway/discovery.mjs";
import { PaddleAdapter } from "../src/adapters/paddle.mjs";
import { BoxClient } from "../src/box/client.mjs";
import { runZeroSecretAudit } from "../src/agent/proof.mjs";

async function main() {
  console.log("=== PESUT FASE 0 SMOKE TEST ===\n");

  // 1. Zero-secret check
  const sec = runZeroSecretAudit(process.cwd());
  console.log(`[1] Zero-Secret Audit: ${sec.passed ? "PASS" : "FAIL"} (${sec.envVarsChecked} env vars, ${sec.filesScanned} files scanned)`);
  if (!sec.passed) {
    console.error("    SECRET LEAKS:", JSON.stringify({ env: sec.envSecretHits, files: sec.fileSecretHits }));
    process.exitCode = 1;
  }

  // 2. Discover connectors
  const connectors = await discoverConnectors();
  console.log(`[2] Connector Discovery:`);
  console.log(`    Paddle: ${connectors.paddle.url || "NOT FOUND"} (${connectors.paddle.source || "none"})`);
  console.log(`    Box:    ${connectors.box.url || "NOT FOUND"} (${connectors.box.source || "none"})`);
  if (connectors.errors.length) {
    console.log(`    Discovery notes: ${connectors.errors.join(" | ")}`);
  }

  // 3. Paddle Read & Write-Block Gate
  if (connectors.paddle.url) {
    const paddle = new PaddleAdapter({ gatewayBaseUrl: connectors.paddle.url });
    const perm = await paddle.introspectPermissions();
    console.log(`[3] Paddle Introspection: HTTP ${perm.status} | readProbe=${perm.readProbe.status} (${perm.readProbe.latencyMs}ms) | writePerms=${perm.writePermissions.length}`);
    if (perm.permissions) {
      console.log(`    caller.permissions: ${perm.permissions.join(", ")}`);
    }

    const probe = await paddle.probeBlockedWrite();
    console.log(`[4] Paddle Read-Only Proof: ${probe.passed ? "PASS" : "FAIL"}`);
    console.log(`    GET  ${probe.readCheck.endpoint} -> HTTP ${probe.readCheck.status} (${probe.readCheck.latencyMs}ms, req=${probe.readCheck.requestId})`);
    console.log(`    POST ${probe.writeBlockCheck.endpoint} -> HTTP ${probe.writeBlockCheck.status} (${probe.writeBlockCheck.errorCode || "blocked"}: ${probe.writeBlockCheck.errorDetail || ""}, ${probe.writeBlockCheck.latencyMs}ms)`);
    if (!probe.passed) process.exitCode = 1;
  } else {
    console.log(`[3-4] SKIPPED Paddle tests (connector URL not discovered).`);
    process.exitCode = 1;
  }

  // 4. Box Read & Upload Gate
  if (connectors.box.url) {
    const box = new BoxClient({
      gatewayBaseUrl: connectors.box.url,
      uploadBaseUrl: connectors.boxUploadUrl,
    });
    try {
      const pol = await box.fetchPricingPolicy();
      console.log(`[5] Box Read Policy: PASS (${pol.meta.fileName}, id=${pol.meta.fileId}, ${pol.meta.bytes} bytes, sha256=${pol.meta.sha256.slice(0, 12)}...)`);
    } catch (err) {
      console.error(`[5] Box Read Policy: FAIL — ${err.message}`);
      process.exitCode = 1;
    }

    try {
      const pub = await box.publishAuditPack({
        rootFolderName: "Billing-Audits",
        runFolderName: `smoke-${Date.now()}`,
        files: [
          {
            fileName: "smoke-check.txt",
            content: `Pesut Fase 0 Smoke Test OK at ${new Date().toISOString()}\n`,
            contentType: "text/plain; charset=utf-8",
          },
        ],
      });
      console.log(`[6] Box Upload Pack: PASS (${pub.runFolderPath}, fileId=${pub.files[0]?.fileId})`);
    } catch (err) {
      console.error(`[6] Box Upload Pack: FAIL — ${err.message}`);
      process.exitCode = 1;
    }
  } else {
    console.log(`[5-6] SKIPPED Box tests (connector URL not discovered).`);
    process.exitCode = 1;
  }

  console.log(`\n=== SMOKE TEST FINISHED (exit=${process.exitCode || 0}) ===`);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(1);
});
