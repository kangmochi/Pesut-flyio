import fs from "node:fs";
import path from "node:path";

/**
 * Persistent SQLite store for Pesut's agent memory, exception ledger,
 * delta tracking, and audit run history.
 *
 * Uses Node's built-in `node:sqlite` (DatabaseSync, zero native compilation)
 * with a clean atomic JSON fallback if executed on Node < 22.5.
 */
export class AgentStore {
  constructor(dataDir = "./data") {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = path.join(this.dataDir, "pesut.sqlite");
    this.jsonFallbackPath = path.join(this.dataDir, "pesut_state.json");
    this.mode = "json";
    this.db = null;
    this.state = {
      runs: [],
      exceptions: {},
      actionLogs: [],
      proofCache: null,
    };
  }

  async init() {
    try {
      const sqlite = await import("node:sqlite");
      this.db = new sqlite.DatabaseSync(this.dbPath);
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS audit_runs (
          id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          provider TEXT NOT NULL,
          summary_json TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS exceptions (
          fingerprint TEXT PRIMARY KEY,
          rule_id TEXT NOT NULL,
          customer_email TEXT,
          decision TEXT NOT NULL,
          reason TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS action_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at TEXT NOT NULL,
          action_type TEXT NOT NULL,
          fingerprint TEXT,
          detail_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS kv_meta (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      this.mode = "sqlite";
    } catch {
      this.mode = "json";
      if (fs.existsSync(this.jsonFallbackPath)) {
        try {
          this.state = JSON.parse(fs.readFileSync(this.jsonFallbackPath, "utf8"));
        } catch {
          // Keep clean default state
        }
      }
      this._flushJson();
    }
    return this.mode;
  }

  _flushJson() {
    const tmp = `${this.jsonFallbackPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmp, this.jsonFallbackPath);
  }

  saveAuditRun(run) {
    if (this.mode === "sqlite") {
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO audit_runs (id, created_at, provider, summary_json, payload_json) VALUES (?, ?, ?, ?, ?)`
      );
      stmt.run(
        run.runId,
        run.createdAt,
        run.provider,
        JSON.stringify(run.summary),
        JSON.stringify(run)
      );
      return;
    }
    this.state.runs.unshift(run);
    this.state.runs = this.state.runs.slice(0, 30);
    this._flushJson();
  }

  getLatestRun() {
    if (this.mode === "sqlite") {
      const row = this.db
        .prepare(`SELECT payload_json FROM audit_runs ORDER BY created_at DESC LIMIT 1`)
        .get();
      return row ? JSON.parse(row.payload_json) : null;
    }
    return this.state.runs[0] || null;
  }

  getPreviousRun(excludeRunId = null) {
    if (this.mode === "sqlite") {
      const row = excludeRunId
        ? this.db
            .prepare(`SELECT payload_json FROM audit_runs WHERE id != ? ORDER BY created_at DESC LIMIT 1`)
            .get(excludeRunId)
        : this.db
            .prepare(`SELECT payload_json FROM audit_runs ORDER BY created_at DESC LIMIT 1 OFFSET 1`)
            .get();
      return row ? JSON.parse(row.payload_json) : null;
    }
    const filtered = excludeRunId
      ? this.state.runs.filter((r) => r.runId !== excludeRunId)
      : this.state.runs.slice(1);
    return filtered[0] || null;
  }

  listRuns(limit = 10) {
    if (this.mode === "sqlite") {
      const rows = this.db
        .prepare(`SELECT id, created_at, provider, summary_json FROM audit_runs ORDER BY created_at DESC LIMIT ?`)
        .all(limit);
      return rows.map((r) => ({
        runId: r.id,
        createdAt: r.created_at,
        provider: r.provider,
        summary: JSON.parse(r.summary_json),
      }));
    }
    return this.state.runs.slice(0, limit).map((r) => ({
      runId: r.runId,
      createdAt: r.createdAt,
      provider: r.provider,
      summary: r.summary,
    }));
  }

  listExceptions() {
    if (this.mode === "sqlite") {
      const rows = this.db
        .prepare(`SELECT * FROM exceptions ORDER BY updated_at DESC`)
        .all();
      return rows.map((r) => ({
        fingerprint: r.fingerprint,
        ruleId: r.rule_id,
        customerEmail: r.customer_email,
        decision: r.decision,
        reason: r.reason,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
    }
    return Object.values(this.state.exceptions).sort((a, b) =>
      String(b.updatedAt).localeCompare(String(a.updatedAt))
    );
  }

  getExceptionMap() {
    const map = new Map();
    for (const ex of this.listExceptions()) {
      map.set(ex.fingerprint, ex);
    }
    return map;
  }

  upsertException({ fingerprint, ruleId, customerEmail = "", decision = "APPROVED_EXCEPTION", reason }) {
    const now = new Date().toISOString();
    if (this.mode === "sqlite") {
      const existing = this.db
        .prepare(`SELECT created_at FROM exceptions WHERE fingerprint = ?`)
        .get(fingerprint);
      const createdAt = existing?.created_at || now;
      this.db
        .prepare(
          `INSERT OR REPLACE INTO exceptions (fingerprint, rule_id, customer_email, decision, reason, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(fingerprint, ruleId, customerEmail, decision, reason, createdAt, now);
    } else {
      const createdAt = this.state.exceptions[fingerprint]?.createdAt || now;
      this.state.exceptions[fingerprint] = {
        fingerprint,
        ruleId,
        customerEmail,
        decision,
        reason,
        createdAt,
        updatedAt: now,
      };
      this._flushJson();
    }

    this.logAction("EXCEPTION_UPSERT", fingerprint, { ruleId, customerEmail, decision, reason });
    return { fingerprint, ruleId, customerEmail, decision, reason, updatedAt: now };
  }

  revokeException(fingerprint) {
    if (this.mode === "sqlite") {
      this.db.prepare(`DELETE FROM exceptions WHERE fingerprint = ?`).run(fingerprint);
    } else {
      delete this.state.exceptions[fingerprint];
      this._flushJson();
    }
    this.logAction("EXCEPTION_REVOKED", fingerprint, {});
    return { revoked: true, fingerprint };
  }

  logAction(actionType, fingerprint, detail = {}) {
    const now = new Date().toISOString();
    if (this.mode === "sqlite") {
      this.db
        .prepare(`INSERT INTO action_logs (created_at, action_type, fingerprint, detail_json) VALUES (?, ?, ?, ?)`)
        .run(now, actionType, fingerprint || null, JSON.stringify(detail));
      return;
    }
    this.state.actionLogs.unshift({ createdAt: now, actionType, fingerprint, detail });
    this.state.actionLogs = this.state.actionLogs.slice(0, 100);
    this._flushJson();
  }

  listActionLogs(limit = 20) {
    if (this.mode === "sqlite") {
      const rows = this.db
        .prepare(`SELECT id, created_at, action_type, fingerprint, detail_json FROM action_logs ORDER BY id DESC LIMIT ?`)
        .all(limit);
      return rows.map((r) => ({
        id: r.id,
        createdAt: r.created_at,
        actionType: r.action_type,
        fingerprint: r.fingerprint,
        detail: JSON.parse(r.detail_json),
      }));
    }
    return this.state.actionLogs.slice(0, limit);
  }

  setMeta(key, value) {
    const now = new Date().toISOString();
    if (this.mode === "sqlite") {
      this.db
        .prepare(`INSERT OR REPLACE INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`)
        .run(key, JSON.stringify(value), now);
      return;
    }
    if (key === "proof_cache") this.state.proofCache = value;
    this._flushJson();
  }

  getMeta(key) {
    if (this.mode === "sqlite") {
      const row = this.db.prepare(`SELECT value_json FROM kv_meta WHERE key = ?`).get(key);
      return row ? JSON.parse(row.value_json) : null;
    }
    if (key === "proof_cache") return this.state.proofCache;
    return null;
  }

  close() {
    if (this.db && typeof this.db.close === "function") {
      this.db.close();
      this.db = null;
    }
  }
}
