import fs from "node:fs";
import path from "node:path";

const SECRET_PATTERNS = [
  { name: "Paddle API key (pdl_)", regex: /pdl_(?:sdbx|live)_apikey_[A-Za-z0-9_-]{12,}/ },
  { name: "Stripe key (sk_/rk_)", regex: /\b(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{12,}\b/ },
  { name: "Raw Bearer token", regex: /Authorization:\s*Bearer\s+[A-Za-z0-9._-]{20,}/i },
  { name: "Box developer token", regex: /\bbox_(?:dev|oauth)_[A-Za-z0-9]{16,}\b/i },
];

const SENSITIVE_ENV_NAMES = [
  "PADDLE_API_KEY",
  "STRIPE_SECRET_KEY",
  "BOX_ACCESS_TOKEN",
  "BOX_REFRESH_TOKEN",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
];

/**
 * Scans Sprite environment variables and project source files to verify
 * zero provider API keys or OAuth tokens exist inside the Sprite.
 */
export function runZeroSecretAudit(projectRoot = process.cwd()) {
  const envHits = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (SENSITIVE_ENV_NAMES.includes(k) && v) {
      envHits.push({ envVar: k, reason: "Sensitive provider env var present" });
    }
    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(String(v || ""))) {
        envHits.push({ envVar: k, reason: `Matched ${pat.name}` });
      }
    }
  }

  const fileHits = [];
  let filesScanned = 0;
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if ([".git", "node_modules", "data"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(mjs|js|ts|json|md|py|sh|yml|yaml|html|css)$/i.test(entry.name)) {
        filesScanned += 1;
        try {
          const text = fs.readFileSync(full, "utf8");
          for (const pat of SECRET_PATTERNS) {
            if (pat.regex.test(text)) {
              fileHits.push({
                file: path.relative(projectRoot, full),
                reason: `Matched ${pat.name}`,
              });
            }
          }
        } catch {
          // ignore unreadable files
        }
      }
    }
  };
  walk(projectRoot);

  return {
    scannedAt: new Date().toISOString(),
    envVarsChecked: Object.keys(process.env).length,
    filesScanned,
    envSecretHits: envHits,
    fileSecretHits: fileHits,
    passed: envHits.length === 0 && fileHits.length === 0,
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
