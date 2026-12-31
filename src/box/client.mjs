import crypto from "node:crypto";

/**
 * Fly.io Sprites Box Connector client (zero-secret OAuth via Sprites Gateway).
 * Strictly uses supported native Box connector operations:
 * - List folders (`GET /2.0/folders/:id/items`)
 * - Create folders (`POST /2.0/folders`)
 * - Download files (`GET /2.0/files/:id/content`)
 * - Upload new files (`POST .../files/content` multipart/form-data)
 * Does NOT depend on Shared Links, Comments, Tasks, or Webhooks.
 */
export class BoxClient {
  constructor({ gatewayBaseUrl, uploadBaseUrl = "" }) {
    this.gatewayBaseUrl = String(gatewayBaseUrl || "").replace(/\/+$/, "");
    this.uploadBaseUrl = String(uploadBaseUrl || "").replace(/\/+$/, "");
  }

  isConfigured() {
    return Boolean(this.gatewayBaseUrl);
  }

  async _request(path, { method = "GET", headers = {}, body = null, baseOverride = null, rawResponse = false } = {}) {
    if (!this.gatewayBaseUrl) {
      throw new Error("Box Sprites gateway URL is not configured or discovered.");
    }
    const base = baseOverride || this.gatewayBaseUrl;
    const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
    const started = performance.now();

    const res = await fetch(url, {
      method,
      headers: {
        "User-Agent": "Pesut-Agent/1.0",
        ...headers,
      },
      body,
      redirect: "follow",
      signal: AbortSignal.timeout(20000),
    });

    const latencyMs = Math.round(performance.now() - started);
    if (rawResponse) {
      const text = await res.text();
      return { ok: res.ok, status: res.status, latencyMs, text, url };
    }

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { ok: res.ok, status: res.status, latencyMs, data: json, url };
  }

  async listFolder(folderId = "0") {
    const resp = await this._request(
      `/2.0/folders/${encodeURIComponent(folderId)}/items?limit=100&fields=id,name,size,sha1`
    );
    if (!resp.ok) {
      throw new Error(`Box listFolder(${folderId}) failed (${resp.status}): ${JSON.stringify(resp.data)}`);
    }
    return {
      entries: resp.data?.entries || [],
      latencyMs: resp.latencyMs,
      status: resp.status,
    };
  }

  async findFolderByName(name, parentId = "0") {
    const { entries, latencyMs } = await this.listFolder(parentId);
    const match = entries.find(
      (e) => e.type === "folder" && String(e.name).toLowerCase() === String(name).toLowerCase()
    );
    return { folder: match || null, latencyMs };
  }

  async ensureFolder(name, parentId = "0") {
    const existing = await this.findFolderByName(name, parentId);
    if (existing.folder) {
      return { folder: existing.folder, created: false, latencyMs: existing.latencyMs };
    }
    const resp = await this._request("/2.0/folders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, parent: { id: String(parentId) } }),
    });
    if (resp.status === 409 && resp.data?.context_info?.conflicts?.[0]) {
      return { folder: resp.data.context_info.conflicts[0], created: false, latencyMs: resp.latencyMs };
    }
    if (!resp.ok) {
      throw new Error(`Box createFolder(${name}) failed (${resp.status}): ${JSON.stringify(resp.data)}`);
    }
    return { folder: resp.data, created: true, latencyMs: resp.latencyMs };
  }

  /**
   * Reads `/Billing-Policies/pricing-policy.json` from Box via the Sprites gateway.
   */
  async fetchPricingPolicy({ folderName = "Billing-Policies", fileName = "pricing-policy.json" } = {}) {
    const telemetry = [];
    const { folder, latencyMs: folderMs } = await this.findFolderByName(folderName, "0");
    telemetry.push({ source: "box", endpoint: `/2.0/folders/0/items`, method: "GET", status: 200, latencyMs: folderMs, ok: true });

    if (!folder) {
      throw new Error(`Box folder "/${folderName}" not found. Create it in Box root and upload ${fileName}.`);
    }

    const { entries, latencyMs: listMs } = await this.listFolder(folder.id);
    telemetry.push({ source: "box", endpoint: `/2.0/folders/${folder.id}/items`, method: "GET", status: 200, latencyMs: listMs, ok: true });

    const file = entries.find(
      (e) => e.type === "file" && String(e.name).toLowerCase() === String(fileName).toLowerCase()
    );
    if (!file) {
      throw new Error(`Box file "/${folderName}/${fileName}" not found inside folder ${folder.id}.`);
    }

    const dl = await this._request(`/2.0/files/${encodeURIComponent(file.id)}/content`, {
      rawResponse: true,
    });
    telemetry.push({
      source: "box",
      endpoint: `/2.0/files/${file.id}/content`,
      method: "GET",
      status: dl.status,
      latencyMs: dl.latencyMs,
      ok: dl.ok,
    });

    if (!dl.ok) {
      throw new Error(`Box download file ${file.id} failed (${dl.status}): ${dl.text.slice(0, 200)}`);
    }

    const policy = JSON.parse(dl.text);
    const sha256 = crypto.createHash("sha256").update(dl.text).digest("hex");

    return {
      policy,
      meta: {
        source: "box",
        folderId: folder.id,
        folderName,
        fileId: file.id,
        fileName: file.name,
        sha256,
        bytes: Buffer.byteLength(dl.text, "utf8"),
      },
      telemetry,
    };
  }

  /**
   * Uploads a file to a Box folder using multipart/form-data.
   * Tries Box upload gateway endpoint conventions supported by Fly.io Sprites Box connector.
   */
  async uploadFile({ parentFolderId, fileName, content, contentType = "text/plain; charset=utf-8" }) {
    const attributes = JSON.stringify({
      name: fileName,
      parent: { id: String(parentFolderId) },
    });

    const form = new FormData();
    form.append("attributes", attributes);
    const blob = new Blob([content], { type: contentType });
    form.append("file", blob, fileName);

    // Fly.io Box gateway routes upload.box.com under `/upload/files/content`
    // (attributes field must precede file field; 50 MiB max).
    const candidates = [];
    if (this.uploadBaseUrl) {
      candidates.push({ base: this.uploadBaseUrl, path: "/upload/files/content" });
      candidates.push({ base: this.uploadBaseUrl, path: "/api/2.0/files/content" });
    }
    candidates.push(
      { base: this.gatewayBaseUrl, path: "/upload/files/content" },
      { base: this.gatewayBaseUrl, path: "/upload/api/2.0/files/content" },
      { base: this.gatewayBaseUrl, path: "/api/2.0/files/content" }
    );

    let lastError = null;
    for (const c of candidates) {
      const resp = await this._request(c.path, {
        method: "POST",
        baseOverride: c.base,
        body: form,
      });

      if (resp.ok) {
        const uploaded = resp.data?.entries?.[0] || resp.data;
        return {
          ok: true,
          status: resp.status,
          latencyMs: resp.latencyMs,
          fileId: uploaded?.id || null,
          fileName: uploaded?.name || fileName,
          sha1: uploaded?.sha1 || null,
          sizeBytes: uploaded?.size ?? Buffer.byteLength(content, "utf8"),
          endpointUsed: c.path,
        };
      }

      // If 409 name conflict, surface cleanly; if 404/405 try next upload route convention
      if (resp.status === 409) {
        lastError = `Box file name conflict for "${fileName}" (409)`;
        break;
      }
      lastError = `${c.path} -> HTTP ${resp.status}: ${JSON.stringify(resp.data).slice(0, 180)}`;
      if (resp.status !== 404 && resp.status !== 405) {
        break;
      }
    }

    throw new Error(`Box uploadFile("${fileName}") failed: ${lastError}`);
  }

  /**
   * Idempotently creates `/Billing-Audits/<runFolderName>` and uploads audit-report.md,
   * findings.csv, and evidence.json. On retry, existing files in the same run folder are
   * reused rather than duplicated. On mid-pack failure, attaches structured `partialResult`
   * to the thrown error so the caller can persist the partial state and telemetry.
   */
  async publishAuditPack({ rootFolderName = "Billing-Audits", runFolderName, files }) {
    const telemetry = [];
    const rootRes = await this.ensureFolder(rootFolderName, "0");
    telemetry.push({ source: "box", endpoint: `ensureFolder(${rootFolderName})`, method: "POST/GET", status: 200, latencyMs: rootRes.latencyMs, ok: true });

    const subRes = await this.ensureFolder(runFolderName, rootRes.folder.id);
    telemetry.push({ source: "box", endpoint: `ensureFolder(${runFolderName})`, method: "POST/GET", status: 200, latencyMs: subRes.latencyMs, ok: true });

    // Check existing files in the authoritative run folder to support idempotent retry
    const existingList = await this.listFolder(subRes.folder.id);
    telemetry.push({
      source: "box",
      endpoint: `/2.0/folders/${subRes.folder.id}/items`,
      method: "GET",
      status: existingList.status,
      latencyMs: existingList.latencyMs,
      ok: true,
    });
    const existingByName = new Map(
      (existingList.entries || [])
        .filter((e) => e.type === "file")
        .map((e) => [String(e.name).toLowerCase(), e])
    );

    const uploadedFiles = [];
    for (const f of files) {
      const localSha1 = crypto.createHash("sha1").update(f.content, "utf8").digest("hex");
      const localSha256 = crypto.createHash("sha256").update(f.content, "utf8").digest("hex");
      const existing = existingByName.get(String(f.fileName).toLowerCase());

      if (existing) {
        const remoteSha1 = existing.sha1 ? String(existing.sha1).toLowerCase() : null;
        if (remoteSha1 && remoteSha1 === localSha1) {
          uploadedFiles.push({
            fileId: existing.id,
            fileName: existing.name,
            sizeBytes: existing.size ?? Buffer.byteLength(f.content, "utf8"),
            sha1: remoteSha1,
            sha256: localSha256,
            latencyMs: 0,
            reusedExisting: true,
            contentHashVerified: true,
          });
          continue;
        }
        // Fail closed: NEVER certify stale or unverified Box content as complete on filename match alone
        const mismatchErr = new Error(
          `Content mismatch for existing Box file "${f.fileName}" (remote sha1=${remoteSha1 || "unverified"} vs local sha1=${localSha1}); refusing to certify stale Box content as complete.`
        );
        mismatchErr.statusCode = 409;
        telemetry.push({
          source: "box",
          endpoint: `/2.0/folders/${subRes.folder.id}/items`,
          method: "VERIFY",
          status: 409,
          latencyMs: 0,
          ok: false,
        });
        mismatchErr.partialResult = {
          status: uploadedFiles.length > 0 ? "partial" : "conflict",
          publishedAt: new Date().toISOString(),
          rootFolderId: rootRes.folder.id,
          runFolderId: subRes.folder.id,
          runFolderPath: `/${rootFolderName}/${runFolderName}`,
          files: uploadedFiles,
          expectedCount: files.length,
          failedFile: {
            fileName: f.fileName,
            error: mismatchErr.message,
          },
          telemetry,
        };
        throw mismatchErr;
      }

      try {
        const res = await this.uploadFile({
          parentFolderId: subRes.folder.id,
          fileName: f.fileName,
          content: f.content,
          contentType: f.contentType,
        });
        telemetry.push({
          source: "box",
          endpoint: res.endpointUsed,
          method: "POST",
          status: res.status,
          latencyMs: res.latencyMs,
          ok: true,
        });
        uploadedFiles.push({
          fileId: res.fileId,
          fileName: res.fileName,
          sizeBytes: res.sizeBytes,
          sha1: res.sha1 || localSha1,
          sha256: localSha256,
          latencyMs: res.latencyMs,
          reusedExisting: false,
          contentHashVerified: true,
        });
      } catch (err) {
        telemetry.push({
          source: "box",
          endpoint: "/upload/files/content",
          method: "POST",
          status: 502,
          latencyMs: 0,
          ok: false,
        });
        err.partialResult = {
          status: uploadedFiles.length > 0 ? "partial" : "failed",
          publishedAt: new Date().toISOString(),
          rootFolderId: rootRes.folder.id,
          runFolderId: subRes.folder.id,
          runFolderPath: `/${rootFolderName}/${runFolderName}`,
          files: uploadedFiles,
          expectedCount: files.length,
          failedFile: {
            fileName: f.fileName,
            error: err.message,
          },
          telemetry,
        };
        throw err;
      }
    }

    return {
      status: "complete",
      publishedAt: new Date().toISOString(),
      rootFolderId: rootRes.folder.id,
      runFolderId: subRes.folder.id,
      runFolderPath: `/${rootFolderName}/${runFolderName}`,
      files: uploadedFiles,
      expectedCount: files.length,
      failedFile: null,
      telemetry,
    };
  }
}
