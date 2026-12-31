import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Discovers Fly.io Sprites zero-secret connector gateway URLs at runtime.
 * Never reads or stores raw provider API keys or OAuth tokens.
 */
export async function discoverConnectors() {
  const result = {
    paddle: {
      url: normalizeUrl(process.env.PESUT_PADDLE_GATEWAY_URL || ""),
      source: process.env.PESUT_PADDLE_GATEWAY_URL ? "env:gateway_url" : null,
      id: null,
      provider: "custom_api",
    },
    box: {
      url: normalizeUrl(process.env.PESUT_BOX_GATEWAY_URL || ""),
      source: process.env.PESUT_BOX_GATEWAY_URL ? "env:gateway_url" : null,
      id: null,
      provider: "box",
    },
    boxUploadUrl: normalizeUrl(process.env.PESUT_BOX_UPLOAD_GATEWAY_URL || ""),
    gatewayRawList: [],
    errors: [],
  };

  // 1. Try `sprite-env connectors list --json` inside Fly.io Sprite
  if (!result.paddle.url || !result.box.url) {
    try {
      const { stdout } = await execFileAsync("sprite-env", ["connectors", "list", "--json"], {
        timeout: 4000,
      });
      const parsed = parseConnectorCliOutput(stdout);
      result.gatewayRawList = parsed;
      applyDiscovered(result, parsed, "sprite-env:list");
    } catch (err) {
      result.errors.push(`sprite-env list: ${err.message}`);
    }
  }

  // 2. Fallback: Try `sprite-env connectors find <name>`
  if (!result.paddle.url) {
    for (const q of ["paddle", "custom_api", "sandbox-api"]) {
      const found = await tryCliFind(q);
      if (found) {
        result.paddle.url = normalizeUrl(found.url);
        result.paddle.id = found.id || null;
        result.paddle.source = `sprite-env:find(${q})`;
        break;
      }
    }
  }

  if (!result.box.url) {
    const found = await tryCliFind("box");
    if (found) {
      result.box.url = normalizeUrl(found.url);
      result.box.id = found.id || null;
      result.box.source = "sprite-env:find(box)";
    }
  }

  // 3. Fallback: Try internal gateway list HTTP endpoint
  if (!result.paddle.url || !result.box.url) {
    try {
      const res = await fetch("http://sprite.internal/v1/gateway/list", {
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const json = await res.json();
        const items = Array.isArray(json) ? json : json.connectors || json.data || [];
        result.gatewayRawList = items;
        applyDiscovered(result, items, "http:gateway/list");
      }
    } catch (err) {
      result.errors.push(`gateway/list: ${err.message}`);
    }
  }

  return result;
}

async function tryCliFind(query) {
  try {
    const { stdout } = await execFileAsync("sprite-env", ["connectors", "find", query], {
      timeout: 3000,
    });
    const text = stdout.trim();
    if (!text) return null;

    // Try JSON output first
    try {
      const parsed = JSON.parse(text);
      const item = Array.isArray(parsed) ? parsed[0] : parsed;
      if (item?.url || item?.gateway_url || item?.endpoint) {
        return {
          url: item.url || item.gateway_url || item.endpoint,
          id: item.id || item.connector_id || null,
        };
      }
    } catch {
      // Fall through to line/regex parsing
    }

    const urlMatch = text.match(/https?:\/\/[^\s"'<>]+/i);
    if (urlMatch) {
      return { url: urlMatch[0], id: extractIdFromUrl(urlMatch[0]) };
    }
    return null;
  } catch {
    return null;
  }
}

function parseConnectorCliOutput(stdout) {
  const text = (stdout || "").trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed.connections)) return parsed.connections;
    return parsed.connectors || parsed.data || [];
  } catch {
    // Line-based table fallback
    const items = [];
    for (const line of text.split(/\r?\n/)) {
      const urlMatch = line.match(/https?:\/\/[^\s"'<>]+/i);
      if (urlMatch) {
        items.push({
          raw: line.trim(),
          name: line.trim().toLowerCase(),
          url: urlMatch[0],
          id: extractIdFromUrl(urlMatch[0]),
        });
      }
    }
    return items;
  }
}

function applyDiscovered(target, items, source) {
  for (const item of items) {
    const blob = JSON.stringify(item).toLowerCase();
    const url = item.gateway_base_url || item.gateway_url || item.url || item.endpoint || "";
    const id = item.id || item.connector_id || extractIdFromUrl(url);

    if (
      !target.paddle.url &&
      (item.provider === "custom_api" || blob.includes("paddle"))
    ) {
      if (url) {
        target.paddle.url = normalizeUrl(url);
        target.paddle.id = id;
        target.paddle.source = source;
      }
    }
    if (!target.box.url && (item.provider === "box" || blob.includes("api.box.com"))) {
      if (url) {
        target.box.url = normalizeUrl(url);
        target.box.id = id;
        target.box.source = source;
      }
    }
  }
}

function extractIdFromUrl(url) {
  const parts = String(url).replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || null;
}

export function normalizeUrl(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}
