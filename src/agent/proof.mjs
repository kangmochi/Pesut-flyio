import fs from "node:fs";
import path from "node:path";

const SECRET_PATTERNS = [
  { name: "Paddle API key (pdl_)", regex: /pdl_(?:sdbx|live)_apikey_[A-Za-z0-9_-]{12,}/ },
  { name: "Stripe key (sk_/rk_)", regex: /\b(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{12,}\b/ },
  { name: "Raw Bearer token", regex: /Authorization:\s*Bearer\s+[A-Za-z0-9._-]{20,}/i },
  { name: "Box developer token", regex: /\bbox_(?:dev|oauth)_[A-Za-z0-9]{16,}\b/i },
  { name: "PEM private key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
];

// Any env var whose name looks credential-bearing is flagged unless explicitly allowlisted
const CREDENTIAL_ENV_NAME_REGEX =
  /(?:API_?KEY|SECRET|TOKEN|PASSW(?:OR)?D|PRIVATE_?KEY|ACCESS_?KEY|SEED_?KEY|OAUTH|CREDENTIAL|AUTH_?HEADER)/i;

// Strictly non-credential runtime/platform env vars only (no *_TOKEN or *_SECRET vars)
const SAFE_ENV_ALLOWLIST = new Set([
  "PESUT_PADDLE_GATEWAY_URL",
  "PESUT_BOX_GATEWAY_URL",
  "PESUT_BOX_UPLOAD_GATEWAY_URL",
  "PESUT_DATA_DIR",
  "GPG_TTY",
  "SSH_AUTH_SOCK",
]);

// Skip only known binary/media/database asset extensions; scan ALL other files including dotfiles & extensionless files (e.g. id_rsa, .env)
const BINARY_FILE_EXT_REGEX =
  /\.(?:jpg|jpeg|png|gif|webp|ico|bmp|svgz|woff|woff2|ttf|eot|otf|pdf|zip|gz|tar|tgz|7z|mp3|mp4|wav|mov|sqlite|sqlite-wal|sqlite-shm|db|bin|exe|dll|so|dylib)$/i;

const MAX_SCAN_BYTES = 2 * 1024 * 1024;

/**
 * Fail-closed zero-secret audit:
 * - Flags any credential-like environment variable name (unless explicitly allowlisted)
 *   and scans every env var value for known provider secret patterns.
 * - Scans ALL non-binary project files including dotfiles (.env*) and extensionless files (id_rsa, etc.).
 * - Fails closed (`passed: false`, `incomplete: true`) on any directory/file read error,
 *   oversized skipped text file, or if zero files were scanned.
 */
export function runZeroSecretAudit(projectRoot = process.cwd(), env = process.env) {
  const envHits = [];
  for (const [k, v] of Object.entries(env || {})) {
    const val = String(v || "");
    if (!val) continue;
    if (!SAFE_ENV_ALLOWLIST.has(k) && CREDENTIAL_ENV_NAME_REGEX.test(k)) {
      envHits.push({ envVar: k, reason: "Credential-like environment variable name present" });
    }
    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(val)) {
        envHits.push({ envVar: k, reason: `Matched ${pat.name}` });
      }
    }
  }

  const fileHits = [];
  const scanErrors = [];
  let filesScanned = 0;

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      scanErrors.push({ path: path.relative(projectRoot, dir) || ".", error: err.message });
      return;
    }
    for (const entry of entries) {
      if ([".git", "node_modules", "data"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const rel = path.relative(projectRoot, full);
        scanErrors.push({
          path: rel,
          error: "Symbolic link detected; refusing to certify zero-secret pass across symlink boundary",
        });
        // Also inspect readable non-binary file targets so secret hits are surfaced explicitly
        try {
          const stat = fs.statSync(full);
          if (stat.isFile() && !BINARY_FILE_EXT_REGEX.test(entry.name) && stat.size <= MAX_SCAN_BYTES) {
            filesScanned += 1;
            const text = fs.readFileSync(full, "utf8");
            for (const pat of SECRET_PATTERNS) {
              if (pat.regex.test(text)) {
                fileHits.push({
                  file: rel,
                  reason: `Matched ${pat.name}`,
                });
              }
            }
          }
        } catch (err) {
          scanErrors.push({ path: rel, error: `Unreadable symlink target: ${err.message}` });
        }
      } else if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && !BINARY_FILE_EXT_REGEX.test(entry.name)) {
        try {
          const stat = fs.statSync(full);
          if (stat.size > MAX_SCAN_BYTES) {
            scanErrors.push({
              path: path.relative(projectRoot, full),
              error: `Skipped oversized non-binary file (${stat.size} bytes > ${MAX_SCAN_BYTES})`,
            });
            continue;
          }
          filesScanned += 1;
          const text = fs.readFileSync(full, "utf8");
          for (const pat of SECRET_PATTERNS) {
            if (pat.regex.test(text)) {
              fileHits.push({
                file: path.relative(projectRoot, full),
                reason: `Matched ${pat.name}`,
              });
            }
          }
        } catch (err) {
          scanErrors.push({ path: path.relative(projectRoot, full), error: err.message });
        }
      } else if (!entry.isFile() && !BINARY_FILE_EXT_REGEX.test(entry.name)) {
        scanErrors.push({
          path: path.relative(projectRoot, full),
          error: "Unsupported non-regular filesystem entry; refusing to certify zero-secret pass",
        });
      }
    }
  };
  walk(projectRoot);

  const incomplete = scanErrors.length > 0 || filesScanned === 0;

  return {
    scannedAt: new Date().toISOString(),
    envVarsChecked: Object.keys(env || {}).length,
    filesScanned,
    envSecretHits: envHits,
    fileSecretHits: fileHits,
    scanErrors,
    incomplete,
    passed: !incomplete && envHits.length === 0 && fileHits.length === 0,
  };
}

export function summarizeLatency(telemetry = []) {
  const bySource = { paddle: [], box: [] };
  for (const t of telemetry) {
    const ms = Number(t.latencyMs);
    if (!Number.isFinite(ms)) continue;
    const ep = String(t.endpoint || "");
    const isBox =
      t.source === "box" ||
      (!t.source && (ep.includes("/2.0/") || ep.includes("Folder") || ep.includes("/upload/")));
    if (isBox) {
      bySource.box.push({ ms, ok: Boolean(t.ok) });
    } else {
      bySource.paddle.push({ ms, ok: Boolean(t.ok) });
    }
  }

  const calc = (arr) => {
    if (!arr.length) return { count: 0, successRatePct: null, p50Ms: null, p95Ms: null };
    const sorted = arr.map((x) => x.ms).sort((a, b) => a - b);
    const okCount = arr.filter((x) => x.ok).length;
    const pct = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
    return {
      count: arr.length,
      successRatePct: Number(((okCount / arr.length) * 100).toFixed(1)),
      p50Ms: pct(0.5),
      p95Ms: pct(0.95),
    };
  };

  return {
    paddle: calc(bySource.paddle),
    box: calc(bySource.box),
  };
}
