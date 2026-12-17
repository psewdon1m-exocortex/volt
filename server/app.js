import { mountUpdateFlow } from "./update-flow.js";
import { createBackupPolicy } from "./backup-policy.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import cookieParser from "cookie-parser";
import express from "express";
import { strToU8, zipSync } from "fflate";
import multer from "multer";

import { buildBackupArchive, MAX_COMPRESSED_BYTES, parseBackupArchive } from "./backup.js";
import { openServiceToken, sealServiceToken } from "./crypto.js";
import { generateValue } from "./generators.js";
import { checkRegisteredRelease, resolveRepositoryUrl } from "./release-client.js";
import { inspectWyvern, publishWyvern } from "./wyvern.js";
import {
  createSessionToken,
  hashAccessKey,
  verifyAccessKey,
  verifySessionToken,
} from "./security.js";
import { domainError, MAX_TRASH_RETENTION_DAYS, MIN_TRASH_RETENTION_DAYS } from "./store.js";
import { normalizeEntryPayload, normalizeReason } from "./validation.js";
import { ShareService } from "./shares.js";

const COOKIE_NAME = "volt_session";
const SHARE_COOKIE = "volt_share_session";
const MAX_VAULT_FILE_BYTES = 128 * 1024 * 1024;
const BLOCKED_PROBE_PATH = /(^|\/)\.|\.(?:env|ini|log|sql|bak|backup|old|swp|zip|tar|gz)$/i;

function apiError(res, error, requestId) {
  const status = error.code === "LIMIT_FILE_SIZE" ? 413 : Number(error.status) || 500;
  const code = error.code === "LIMIT_FILE_SIZE" ? "BACKUP_TOO_LARGE" : error.code || "INTERNAL_ERROR";
  if (status >= 500) console.error(`[${requestId}]`, error);
  res.status(status).json({ error: { code, message: status >= 500 ? "Volt could not complete the request" : error.message, request_id: requestId } });
}

function bearerToken(request) {
  const match = /^Bearer\s+(.+)$/i.exec(request.get("authorization") ?? "");
  return match?.[1] ?? null;
}

function validKernelToken(value) {
  return typeof value === "string"
    && value.length >= 32
    && value.length <= 512
    && !/(?:replace-with|change-this|example-token)/i.test(value);
}

function validKernelServiceToken(value) {
  return typeof value === "string"
    && value.length >= 24
    && value.length <= 512
    && !/(?:replace-with|change-this|example-token)/i.test(value);
}

function kernelTokenHash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeKernelUrl(value) {
  try {
    const url = new URL(String(value));
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== "/") return null;
    return url.origin;
  } catch {
    return null;
  }
}

async function probeKernel(url, token, fetchImpl, timeoutMs) {
  const checkedAt = new Date().toISOString();
  if (!url || !token) {
    return {
      reachable: false,
      identity: null,
      checked_at: checkedAt,
      error: "Kernel Register access is not configured",
    };
  }
  try {
    await resolveRepositoryUrl({
      kernelUrl: url,
      kernelServiceToken: token,
      key: "repositories.volt.url",
      version: "settings-probe",
      fetchImpl,
      timeoutMs,
    });
    return {
      reachable: true,
      identity: "exocortex-kernel",
      checked_at: checkedAt,
      error: null,
    };
  } catch (error) {
    return {
      reachable: false,
      identity: null,
      checked_at: checkedAt,
      error: error instanceof Error && error.message !== "fetch failed"
        ? error.message
        : "Kernel Register is unreachable",
    };
  }
}

export function createApp({
  store,
  sessionKey,
  accessKey,
  persistAccessKey = null,
  kernelToken,
  kernelUrlSeed = "http://127.0.0.1:18180",
  kernelServiceUrl = "",
  kernelServiceToken = "",
  appVersion = "0.1.5",
  secureCookies = false,
  trustProxy = false,
  distDir = null,
  neptuneClient = null,
  updaterClient = null,
  updaterControlToken = "",
  neptuneExportTokenFile = null,
  neptuneExportUrl = "http://127.0.0.1:18184/api/v1/internal/neptune/backup",
  releaseFetch = globalThis.fetch,
  updateCheckTimeoutMs = 5_000,
}) {
  const app = express();
  const shares = new ShareService(store);
  const backupPolicy = createBackupPolicy({
    client: neptuneClient, configured: () => Boolean(neptuneExportTokenFile),
    readPending: () => JSON.parse(store.getSetting("backup_policy_restore") || "null"),
    writePending: value => store.setSetting("backup_policy_restore", JSON.stringify(value)),
  });
  const currentBackup = async () => {
    const intent = await backupPolicy.exportIntent();
    return buildBackupArchive({ ...store.exportLogicalState(), backup_policy: intent }, appVersion, store.createPortableSnapshot());
  };
  app.disable("x-powered-by");
  if (trustProxy) app.set("trust proxy", trustProxy);

  if (!store.getSetting("access_key_hash")) store.setSetting("access_key_hash", hashAccessKey(accessKey));
  if (!store.getSetting("kernel_token_hash") && validKernelToken(kernelToken)) {
    store.setSetting("kernel_token_hash", kernelTokenHash(kernelToken));
    store.audit({ actor: "system:migration", action: "kernel_access.configure" });
  }
  if (!store.getSetting("kernel_service_token_sealed") && kernelServiceToken) {
    store.setSetting("kernel_service_token_sealed", sealServiceToken(sessionKey, kernelServiceToken));
  }
  const currentKernelServiceToken = () => {
    const sealed = store.getSetting("kernel_service_token_sealed");
    return sealed ? openServiceToken(sessionKey, sealed) : "";
  };
  const configuredKernelUrl = normalizeKernelUrl(kernelServiceUrl);
  const storedKernelUrl = store.getSetting("kernel_url");
  const legacyKernelUrls = new Set(["http://127.0.0.1:18180", "http://host.docker.internal:18180"]);
  if (!storedKernelUrl || (configuredKernelUrl && legacyKernelUrls.has(storedKernelUrl))) {
    const kernelUrl = configuredKernelUrl ?? normalizeKernelUrl(kernelUrlSeed);
    if (kernelUrl) store.setSetting("kernel_url", kernelUrl);
  }

  const loginAttempts = new Map();
  const networkActor = (address) => `network:${createHmac("sha256", sessionKey).update(String(address)).digest("hex").slice(0, 20)}`;
  function pruneLoginAttempts(now) {
    if (loginAttempts.size < 2_048) return;
    for (const [address, attempt] of loginAttempts) {
      if (attempt.blockedUntil <= now && attempt.lastAttempt < now - 5 * 60_000) loginAttempts.delete(address);
    }
    while (loginAttempts.size >= 2_048) loginAttempts.delete(loginAttempts.keys().next().value);
  }
  const backupUpload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: MAX_COMPRESSED_BYTES } });
  const vaultUpload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: MAX_VAULT_FILE_BYTES } });

  app.use((request, response, next) => {
    request.requestId = randomUUID();
    response.setHeader("X-Request-ID", request.requestId);
    response.set({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
      "Cross-Origin-Opener-Policy": "same-origin",
      "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
      "Cache-Control": "no-store, max-age=0",
      Pragma: "no-cache",
    });
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'; img-src 'self' data:; font-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'",
    );
    next();
  });
  app.use((request, response, next) => {
    if (BLOCKED_PROBE_PATH.test(request.path)) return response.status(404).json({ error: { code: "NOT_FOUND", message: "Not found" } });
    next();
  });
  app.use(express.json({ limit: "2mb", type: "application/json" }));
  app.use(cookieParser());

  function requireSameOrigin(request, _response, next) {
    const origin = request.get("origin");
    if (origin) {
      try {
        const expectedOrigin = `${request.protocol}://${request.get("host")}`;
        if (new URL(origin).origin !== expectedOrigin) {
          throw domainError(403, "ORIGIN_REJECTED", "Cross-origin mutation rejected");
        }
      } catch (error) {
        return next(error.status ? error : domainError(403, "ORIGIN_REJECTED", "Invalid request origin"));
      }
    }
    next();
  }

  function requireOperator(request, _response, next) {
    const token = request.cookies[COOKIE_NAME];
    const session = verifySessionToken(token, sessionKey, store.getAuthGeneration());
    if (!session) return next(domainError(401, "AUTH_REQUIRED", "Unlock Volt to continue"));
    request.actor = session.sub;
    next();
  }

  function requireKernel(request, _response, next) {
    const supplied = bearerToken(request) ?? "";
    const configuredHash = store.getSetting("kernel_token_hash") ?? "";
    const suppliedHash = createHash("sha256").update(supplied).digest();
    const expectedHash = /^[a-f0-9]{64}$/i.test(configuredHash)
      ? Buffer.from(configuredHash, "hex")
      : Buffer.alloc(0);
    if (!supplied || expectedHash.length !== suppliedHash.length || !timingSafeEqual(suppliedHash, expectedHash)) {
      return next(domainError(401, "KERNEL_UNAUTHORIZED", "A valid Kernel token is required"));
    }
    next();
  }

  function requireUpdater(request, _response, next) {
    const supplied = request.get("X-Updater-Token") ?? "";
    const expected = updaterControlToken ?? "";
    const authorized = supplied.length === expected.length
      && supplied.length > 0
      && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
    if (!authorized) return next(domainError(401, "UPDATER_UNAUTHORIZED", "A valid Servitor token is required"));
    next();
  }

  const checkRelease = (service, currentVersion) => checkRegisteredRelease({
    kernelUrl: store.getSetting("kernel_url") ?? kernelServiceUrl,
    kernelServiceToken: currentKernelServiceToken(),
    service,
    currentVersion,
    fetchImpl: releaseFetch,
    timeoutMs: updateCheckTimeoutMs,
  });
  const probeConfiguredKernel = (url = store.getSetting("kernel_url") ?? kernelServiceUrl) => probeKernel(
    url,
    currentKernelServiceToken(),
    releaseFetch,
    updateCheckTimeoutMs,
  );

  app.get("/api/v1/health", (_request, response) => {
    response.json({ status: "ok", service: "volt", schema: "volt.health.v1", version: appVersion });
  });
  app.get("/health/live", (_request, response) => response.json({ status: "ok", locked: false }));

  app.post("/api/v1/session", requireSameOrigin, (request, response, next) => {
    try {
      const ip = request.ip || request.socket.remoteAddress || "unknown";
      pruneLoginAttempts(Date.now());
      const previous = loginAttempts.get(ip) ?? { count: 0, blockedUntil: 0 };
      if (previous.blockedUntil > Date.now()) throw domainError(429, "TOO_MANY_ATTEMPTS", "Wait before trying again");
      const candidate = typeof request.body?.access_key === "string" ? request.body.access_key : "";
      if (!verifyAccessKey(candidate, store.getSetting("access_key_hash"))) {
        const count = previous.count + 1;
        loginAttempts.set(ip, { count, blockedUntil: count >= 5 ? Date.now() + 60_000 : 0, lastAttempt: Date.now() });
        store.audit({ actor: networkActor(ip), action: "session.unlock", status: "denied" });
        throw domainError(401, "INVALID_ACCESS_KEY", "Access Key is incorrect");
      }
      loginAttempts.delete(ip);
      const generation = store.getAuthGeneration();
      response.cookie(COOKIE_NAME, createSessionToken(sessionKey, generation), {
        httpOnly: true,
        sameSite: "strict",
        secure: secureCookies,
        path: "/",
        maxAge: 12 * 60 * 60 * 1000,
      });
      store.audit({ actor: "operator", action: "session.unlock" });
      response.json({ authenticated: true, appearance: "dark", interface: store.getInterfaceSettings() });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/session", (request, response) => {
    const authenticated = Boolean(verifySessionToken(
      request.cookies[COOKIE_NAME],
      sessionKey,
      store.getAuthGeneration(),
    ));
    response.json({ authenticated, appearance: "dark", interface: store.getInterfaceSettings() });
  });

  app.delete("/api/v1/session", requireSameOrigin, (request, response) => {
    response.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: "strict", secure: secureCookies, path: "/" });
    store.audit({ actor: "operator", action: "session.lock" });
    response.status(204).end();
  });

  // Visitor credentials never enter the operator API. The URL fragment is
  // exchanged in a POST body, so it does not appear in HTTP request targets.
  function shareMutation(request, response, next) {
    if (request.get("sec-fetch-site") === "cross-site" || !request.get("origin")) {
      return next(domainError(403, "ORIGIN_REJECTED", "Same-origin request required"));
    }
    return requireSameOrigin(request, response, next);
  }
  app.get("/public/shares/:shareId/policy", (request, response, next) => {
    try { response.json({ ...shares.policy(request.params.shareId), accent: store.getInterfaceSettings().accent }); } catch (error) { next(error); }
  });
  app.post("/public/shares/:shareId/session", shareMutation, (request, response, next) => {
    try {
      const body = request.body;
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["token", "password"].includes(key))) {
        throw domainError(400, "INVALID_REQUEST", "Invalid Share request");
      }
      const session = shares.unlock(request.params.shareId, body.token, body.password, request.ip);
      response.cookie(SHARE_COOKIE, session.token, {
        httpOnly: true, secure: secureCookies, sameSite: "strict",
        path: `/public/shares/${request.params.shareId}`, maxAge: 30 * 60_000,
      });
      response.json({ expires_at: session.expires_at });
    } catch (error) { next(error); }
  });
  app.get("/public/shares/:shareId/entry", (request, response, next) => {
    try { response.json(shares.view(request.params.shareId, request.cookies[SHARE_COOKIE])); } catch (error) { next(error); }
  });
  app.post("/public/shares/:shareId/fields/:fieldId/reveal", shareMutation, (request, response, next) => {
    try { response.json(shares.reveal(request.params.shareId, request.cookies[SHARE_COOKIE], request.params.fieldId)); }
    catch (error) { next(error); }
  });

  app.head(["/api/v1/internal/neptune/backup", "/api/v1/internal/neptune/mirror"], (request, response, next) => {
    try {
      if (!neptuneExportTokenFile) throw domainError(503, "NEPTUNE_NOT_CONFIGURED", "Servitor Backup export token is not configured");
      let expected;
      try { expected = readFileSync(neptuneExportTokenFile, "utf8").trim(); }
      catch { throw domainError(503, "NEPTUNE_NOT_CONFIGURED", "Servitor Backup export token is unavailable"); }
      const supplied = bearerToken(request) ?? "";
      const authorized = supplied.length === expected.length && supplied.length > 0 && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
      if (!authorized) throw domainError(401, "NEPTUNE_UNAUTHORIZED", "Invalid Servitor Backup export token");
      store.db.prepare("SELECT 1").get();
      response.set("X-Neptune-Ready", "1").status(204).end();
    } catch (error) { next(error); }
  });

  app.post("/api/v1/internal/neptune/backup", async (request, response, next) => {
    try {
      if (!neptuneExportTokenFile) throw domainError(503, "NEPTUNE_NOT_CONFIGURED", "Servitor Backup export token is not configured");
      let expected;
      try { expected = readFileSync(neptuneExportTokenFile, "utf8").trim(); }
      catch { throw domainError(503, "NEPTUNE_NOT_CONFIGURED", "Servitor Backup export token is unavailable"); }
      const supplied = bearerToken(request) ?? "";
      const authorized = supplied.length === expected.length && supplied.length > 0 && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
      if (!authorized) throw domainError(401, "NEPTUNE_UNAUTHORIZED", "Invalid Servitor Backup export token");
      backupPolicy.assertExportReady();
      const archive = await currentBackup();
      store.audit({ actor: "service:neptune", action: "backup.export" });
      response.set({ "Content-Type": "application/zip", "Content-Length": String(archive.byteLength), "Cache-Control": "no-store" });
      response.send(Buffer.from(archive));
    } catch (error) { next(error); }
  });

  app.post("/api/v1/internal/neptune/mirror", (request, response, next) => {
    try {
      if (!neptuneExportTokenFile) throw domainError(503, "NEPTUNE_NOT_CONFIGURED", "Servitor Backup export token is not configured");
      let expected;
      try { expected = readFileSync(neptuneExportTokenFile, "utf8").trim(); }
      catch { throw domainError(503, "NEPTUNE_NOT_CONFIGURED", "Servitor Backup export token is unavailable"); }
      const supplied = bearerToken(request) ?? "";
      const authorized = supplied.length === expected.length && supplied.length > 0 && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
      if (!authorized) throw domainError(401, "NEPTUNE_UNAUTHORIZED", "Invalid Servitor Backup export token");
      backupPolicy.assertExportReady();
      const snapshot = store.createPortableSnapshot();
      store.audit({ actor: "service:neptune", action: "mirror.export", target: "personal.volt" });
      response.set({
        "Content-Type": "application/octet-stream",
        "Content-Length": String(snapshot.byteLength),
        "Content-Disposition": 'attachment; filename="personal.volt"',
        "Cache-Control": "no-store",
      });
      response.send(Buffer.from(snapshot));
    } catch (error) { next(error); }
  });

  app.post("/api/v1/internal/kernel/resolve", requireKernel, (request, response, next) => {
    try {
      if (!Array.isArray(request.body?.references) || request.body.references.some((value) => typeof value !== "string")) {
        throw domainError(400, "INVALID_REFERENCE_BATCH", "references must be an array of strings");
      }
      response.json(store.resolveReferences(request.body.references));
    } catch (error) {
      store.audit({
        actor: "service:kernel",
        action: "secret.resolve",
        status: "denied",
        details: { code: error.code ?? "INTERNAL_ERROR" },
      });
      next(error);
    }
  });

  app.post("/api/v1/internal/kernel/wyvern/inspect", requireKernel, (request, response, next) => {
    try { response.json(inspectWyvern(store, request.body?.instance_id)); } catch (error) { next(error); }
  });
  app.post("/api/v1/internal/kernel/wyvern/publish", requireKernel, (request, response, next) => {
    try { response.json(publishWyvern(store, request.body)); } catch (error) { next(error); }
  });

  app.post("/api/v1/internal/updater/restore", requireUpdater, backupUpload.single("file"), (request, response, next) => {
    try {
      if (!request.file) throw domainError(400, "BACKUP_REQUIRED", "Servitor did not provide a Volt backup ZIP");
      const inspected = parseBackupArchive(request.file.buffer);
      const result = store.restoreBackup(inspected, { actor: "service:updater" });
      response.json({ restored: true, ...result });
    } catch (error) { next(error); }
  });

  app.use("/api/v1", requireOperator);

  app.get("/api/v1/shares", (_request, response) => response.json({ shares: shares.list() }));
  app.post("/api/v1/shares", requireSameOrigin, (request, response, next) => {
    try { response.status(201).json(shares.create(request.body)); } catch (error) { next(error); }
  });
  app.get("/api/v1/shares/:shareId/link", (request, response, next) => {
    try { shares.row(request.params.shareId); response.json({ path: shares.link(request.params.shareId) }); }
    catch (error) { next(error); }
  });
  app.patch("/api/v1/shares/:shareId", requireSameOrigin, (request, response, next) => {
    try { response.json(shares.change(request.params.shareId, request.body)); } catch (error) { next(error); }
  });

  app.get("/api/v1/overview", (_request, response) => {
    response.json({ ...store.getStats(), appearance: "dark", interface: store.getInterfaceSettings() });
  });

  app.get("/api/v1/dashboard", (_request, response) => response.json(store.getDashboardStats()));

  app.get("/api/v1/entries", (_request, response) => response.json({ entries: store.listEntries() }));
  app.get("/api/v1/trash", (_request, response) => response.json({
    entries: store.listDeletedEntries(),
    retention_days: store.getTrashRetentionDays(),
  }));
  app.post("/api/v1/trash/:entryId/restore", requireSameOrigin, (request, response, next) => {
    try { response.json(store.restoreDeletedEntry(request.params.entryId)); } catch (error) { next(error); }
  });
  app.delete("/api/v1/trash/:entryId", requireSameOrigin, (request, response, next) => {
    try { store.purgeEntry(request.params.entryId); response.status(204).end(); } catch (error) { next(error); }
  });
  app.post("/api/v1/entries", requireSameOrigin, (request, response, next) => {
    try {
      response.status(201).json(store.createEntry(normalizeEntryPayload(request.body)));
    } catch (error) { next(error); }
  });
  app.post("/api/v1/entries/reorder", requireSameOrigin, (request, response, next) => {
    try {
      if (!Array.isArray(request.body?.ids) || request.body.ids.some((id) => typeof id !== "string")) {
        throw domainError(400, "INVALID_ENTRY_ORDER", "ids must be an array of entry identifiers");
      }
      store.reorderEntries(request.body.ids);
      response.status(204).end();
    } catch (error) { next(error); }
  });
  app.post("/api/v1/entries/:entryId/interactions", requireSameOrigin, (request, response, next) => {
    try { response.json(store.recordEntryInteraction(request.params.entryId, request.body?.action)); }
    catch (error) { next(error); }
  });
  app.get("/api/v1/entries/:entryId", (request, response, next) => {
    try { response.json(store.getEntry(request.params.entryId)); } catch (error) { next(error); }
  });
  app.put("/api/v1/entries/:entryId", requireSameOrigin, (request, response, next) => {
    try {
      response.json(store.updateEntry(request.params.entryId, normalizeEntryPayload(request.body), {
        expectedRevision: request.body.expected_revision,
        reason: normalizeReason(request.body.reason, "updated"),
      }));
    } catch (error) { next(error); }
  });
  app.delete("/api/v1/entries/:entryId", requireSameOrigin, (request, response, next) => {
    try { store.deleteEntry(request.params.entryId); response.status(204).end(); } catch (error) { next(error); }
  });
  app.delete("/api/v1/entries/:entryId/purge", requireSameOrigin, (request, response, next) => {
    try { store.purgeEntry(request.params.entryId); response.status(204).end(); } catch (error) { next(error); }
  });
  app.get("/api/v1/entries/:entryId/revisions", (request, response, next) => {
    try { response.json({ revisions: store.getRevisions(request.params.entryId) }); } catch (error) { next(error); }
  });
  app.get("/api/v1/entries/:entryId/revisions/:revision", (request, response, next) => {
    try { response.json(store.getRevision(request.params.entryId, Number(request.params.revision))); } catch (error) { next(error); }
  });
  app.post("/api/v1/entries/:entryId/revisions/:revision/restore", requireSameOrigin, (request, response, next) => {
    try { response.json(store.restoreRevision(request.params.entryId, Number(request.params.revision))); } catch (error) { next(error); }
  });
  app.post("/api/v1/entries/:entryId/fields/:fieldId/reveal", requireSameOrigin, (request, response, next) => {
    try {
      response.json(store.revealField(request.params.entryId, request.params.fieldId, {
        revisionNumber: request.body?.revision == null ? null : Number(request.body.revision),
      }));
    } catch (error) { next(error); }
  });

  app.post("/api/v1/generate", requireSameOrigin, async (request, response, next) => {
    try { response.json(await generateValue(request.body)); } catch (error) { next(error); }
  });

  app.get("/api/v1/audit", (request, response) => response.json({ events: store.listAudit(request.query.limit, request.query.before_id ?? null) }));
  app.get("/api/v1/logs/archive", (_request, response, next) => {
    try {
      store.audit({ actor: "operator", action: "logs.export" });
      const events = store.listAudit(500).reverse();
      const jsonl = `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
      const archive = Buffer.from(zipSync({
        "volt-audit.jsonl": strToU8(jsonl),
        "README.txt": strToU8("Redacted Volt operator and machine audit events. Secret values are never included.\n"),
      }, { level: 9 }));
      response.set({
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="volt-logs-${new Date().toISOString().replaceAll(":", "-").replace(/\.\d{3}Z$/, "Z")}.zip"`,
        "Content-Length": String(archive.byteLength),
      });
      response.send(archive);
    } catch (error) { next(error); }
  });
  app.get("/api/v1/update/status", async (_request, response) => {
    let updater = { reachable: false, version: null, error: "Local Servitor is not configured" };
    if (updaterClient) {
      try {
        const status = await updaterClient.status();
        updater = { reachable: true, version: status.version ?? null, error: null };
      } catch (error) {
        updater = { reachable: false, version: null, error: error instanceof Error ? error.message : "Local Servitor is unavailable" };
      }
    }
    response.json({
      installed_version: appVersion,
      mechanism: "Local Servitor / Kernel-approved release registry",
      updater,
    });
  });
  app.post("/api/v1/update/check", requireSameOrigin, async (_request, response, next) => {
    try {
      const result = await checkRelease("volt", appVersion);
      store.audit({ actor: "operator", action: "updater.check", target: result.available_version ?? appVersion, details: { update_available: result.update_available } });
      response.json(result);
    } catch (error) {
      store.audit({ actor: "operator", action: "updater.check", status: "error", details: { code: error.code ?? "RELEASE_DISCOVERY_FAILED" } });
      next(error);
    }
  });
  app.post("/api/v1/update/updater/check", requireSameOrigin, async (_request, response, next) => {
    response.status(403).json({ error: "Check Servitor releases with sudo servitor tui on the host" });
  });

  app.post("/api/v1/update/updater/install", requireSameOrigin, async (_request, response, next) => {
    response.status(403).json({ error: "Update Servitor with sudo servitor tui on the host" });
  });
  mountUpdateFlow(app, { prefix: "/api/v1/update-flow", service: "volt", authorize: requireOperator, mutation: [requireSameOrigin],
    headId: process.env.UPDATER_HEAD_ID || process.env.UPDATER_REGISTERED_HEAD_ID || "volt", token: () => updaterControlToken,
    client: updaterClient ?? { status: async () => { throw domainError(503, "UPDATER_UNAVAILABLE", "Servitor is not configured"); } },
    buildBackup: async () => ({ archive: Buffer.from(await currentBackup()), filename: `volt-${new Date().toISOString().replaceAll(":", "-")}.zip` }),
  });
  app.post("/api/v1/update/install", requireSameOrigin, (_req, res) => res.status(426).json({error: "Use the Updates dialog to save and return the same pre-update ZIP"}));
  app.get("/api/v1/update/jobs/:jobId", async (request, response, next) => {
    try {
      if (!updaterClient) throw domainError(503, "UPDATER_NOT_CONFIGURED", "Servitor is not configured");
      const jobId = String(request.params.jobId ?? "");
      if (!/^[A-Za-z0-9-]{1,80}$/.test(jobId)) throw domainError(400, "UPDATE_JOB_INVALID", "Update job ID is invalid");
      response.json(await updaterClient.job(jobId));
    } catch (error) { next(error); }
  });
  app.post("/api/v1/update/jobs/:jobId/rollback", requireSameOrigin, async (request, response, next) => {
    try {
      if (!updaterClient) throw domainError(503, "UPDATER_NOT_CONFIGURED", "Servitor is not configured");
      const jobId = String(request.params.jobId ?? "");
      if (!/^[A-Za-z0-9-]{1,80}$/.test(jobId)) throw domainError(400, "UPDATE_JOB_INVALID", "Update job ID is invalid");
      response.status(202).json(await updaterClient.rollback(jobId));
    } catch (error) { next(error); }
  });
  app.get("/api/v1/settings/interface", (_request, response) => response.json(store.getInterfaceSettings()));
  app.put("/api/v1/settings/interface", requireSameOrigin, (request, response, next) => {
    try {
      const settings = store.setInterfaceSettings(request.body ?? {});
      store.audit({ actor: "operator", action: "interface.change", details: { fields: Object.keys(request.body ?? {}).sort() } });
      response.json(settings);
    } catch (error) { next(error); }
  });
  app.get("/api/v1/settings/trash", (_request, response) => response.json({
    retention_days: store.getTrashRetentionDays(),
    min_days: MIN_TRASH_RETENTION_DAYS,
    max_days: MAX_TRASH_RETENTION_DAYS,
  }));
  app.put("/api/v1/settings/trash", requireSameOrigin, (request, response, next) => {
    try {
      const retentionDays = store.setTrashRetentionDays(request.body?.retention_days);
      const purgedEntries = store.purgeExpiredEntries({ actor: "operator" });
      response.json({
        retention_days: retentionDays,
        min_days: MIN_TRASH_RETENTION_DAYS,
        max_days: MAX_TRASH_RETENTION_DAYS,
        purged_entries: purgedEntries,
      });
    } catch (error) { next(error); }
  });
  app.put("/api/v1/settings/appearance", requireSameOrigin, (request, response) => {
    store.setAppearance("dark");
    response.json({ appearance: "dark", interface: store.getInterfaceSettings() });
  });
  app.put("/api/v1/settings/access-key", requireSameOrigin, (request, response, next) => {
    try {
      const currentAccessKey = request.body?.current_access_key;
      const accessKey = request.body?.new_access_key;
      if (!verifyAccessKey(String(currentAccessKey ?? ""), store.getSetting("access_key_hash"))) {
        throw domainError(403, "CURRENT_ACCESS_KEY_INVALID", "Current Access Key is incorrect");
      }
      if (typeof accessKey !== "string" || accessKey.length === 0) {
        throw domainError(400, "ACCESS_KEY_REQUIRED", "Access Key must be supplied");
      }
      store.rotateAccessKey(accessKey, hashAccessKey(accessKey));
      let startupKeyUpdated = null;
      if (persistAccessKey) {
        try {
          persistAccessKey(accessKey);
          startupKeyUpdated = true;
        } catch (error) {
          startupKeyUpdated = false;
          console.error(`Access Key changed, but the startup key file could not be updated (${error.code ?? "write failed"})`);
        }
      }
      response.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: "strict", secure: secureCookies, path: "/" });
      store.audit({ actor: "operator", action: "access_key.change", details: { startup_key_updated: startupKeyUpdated } });
      response.json({ changed: true, startup_key_updated: startupKeyUpdated });
    } catch (error) { next(error); }
  });

  app.get("/api/v1/settings/kernel-access", async (_request, response) => {
    const url = store.getSetting("kernel_url") ?? kernelServiceUrl;
    response.json({
      configured: Boolean(store.getSetting("kernel_token_hash")),
      url,
      ...(await probeConfiguredKernel(url)),
    });
  });
  app.get("/api/v1/settings/kernel-service-access", async (_request, response) => {
    const url = store.getSetting("kernel_url") ?? kernelServiceUrl;
    response.json({ configured: Boolean(store.getSetting("kernel_service_token_sealed")), url, ...(await probeConfiguredKernel(url)) });
  });
  app.put("/api/v1/settings/kernel-service-access", requireSameOrigin, (request, response, next) => {
    Promise.resolve().then(async () => {
      const token = request.body?.token;
      if (!validKernelServiceToken(token)) throw domainError(400, "INVALID_KERNEL_SERVICE_TOKEN", "Kernel service token must contain between 24 and 512 non-placeholder characters");
      const requestedUrl = request.body?.url;
      const url = requestedUrl === undefined
        ? store.getSetting("kernel_url") ?? kernelServiceUrl
        : normalizeKernelUrl(requestedUrl);
      if (!url) throw domainError(400, "KERNEL_URL_INVALID", "Kernel URL must be an HTTP(S) authority without credentials, path, query or fragment");
      const status = await probeKernel(url, token, releaseFetch, updateCheckTimeoutMs);
      if (!status.reachable) throw domainError(409, "KERNEL_SERVICE_TOKEN_REJECTED", "Kernel Register did not validate the new service token");
      store.updateKernelServiceAccess({ url, sealedToken: sealServiceToken(sessionKey, token) });
      response.json({ configured: true, url, ...status });
    }).catch(next);
  });
  app.put("/api/v1/settings/kernel-access", requireSameOrigin, (request, response, next) => {
    Promise.resolve().then(async () => {
      const token = request.body?.token;
      const requestedUrl = request.body?.url;
      if (token !== undefined && !validKernelToken(token)) {
        throw domainError(400, "INVALID_KERNEL_TOKEN", "Kernel token must contain between 32 and 512 non-placeholder characters");
      }
      let url = store.getSetting("kernel_url") ?? kernelServiceUrl;
      if (requestedUrl !== undefined) {
        const normalized = normalizeKernelUrl(requestedUrl);
        if (!normalized) throw domainError(400, "KERNEL_URL_INVALID", "Kernel URL must be an HTTP(S) authority without credentials, path, query or fragment");
        const status = await probeConfiguredKernel(normalized);
        if (!status.reachable) throw domainError(409, "KERNEL_UNREACHABLE", "The new Kernel URL did not return a healthy Kernel response");
        url = normalized;
      }
      if (requestedUrl === undefined && token === undefined) {
        throw domainError(400, "KERNEL_SETTINGS_EMPTY", "Provide a Kernel URL or replacement token");
      }
      if (requestedUrl !== undefined) store.setSetting("kernel_url", url);
      if (token !== undefined) store.setSetting("kernel_token_hash", kernelTokenHash(token));
      store.audit({ actor: "operator", action: token !== undefined ? "kernel_access.rotate" : "kernel_url.change" });
      response.json({
        configured: Boolean(store.getSetting("kernel_token_hash")),
        url,
        ...(await probeConfiguredKernel(url)),
      });
    }).catch(next);
  });

  app.get("/api/v1/neptune/status", async (_request, response, next) => {
    try {
      if (!neptuneClient) throw domainError(503, "NEPTUNE_NOT_CONFIGURED", "The backup worker is not configured");
      response.json(await neptuneClient.status());
    } catch (error) { next(error); }
  });
  app.get("/api/v1/neptune/availability", async (_request, response, next) => {
    try { response.json(await neptuneClient.availability()); } catch (error) { next(error); }
  });
  app.get("/api/v1/neptune/policy", async (_req, res) => res.json(await backupPolicy.read()));
  app.put("/api/v1/neptune/policy", requireSameOrigin, async (req, res) => res.json(await backupPolicy.mutate(req.body)));
  app.get("/api/v1/neptune/policy/runs", async (_req, res) => res.json(await backupPolicy.runs()));
  app.post("/api/v1/neptune/policy/runs", requireSameOrigin, (_req, res) => res.status(403).json({ message: "Manual backup runs are unavailable; configure the automatic schedule in Settings" }));
  app.post("/api/v1/neptune/initialize", requireSameOrigin, async (request, response, next) => {
    try {
      const code = String(request.body?.enrollment_code ?? "").trim();
      if (!/^[A-Za-z0-9_-]{32}$/.test(code)) throw domainError(400, "NEPTUNE_CODE_INVALID", "Enter a valid 32-character Saturn setup code");
      if (!updaterClient) throw domainError(503, "UPDATER_NOT_CONFIGURED", "Servitor is not configured");
      const job = await updaterClient.initializeNeptune(code, neptuneExportUrl, request.body?.request_id);
      store.audit({ actor: "operator", action: "neptune.initialize", target: String(job.id ?? "accepted") });
      response.status(202).json(job);
    } catch (error) { next(error); }
  });
  app.get("/api/v1/neptune/initializations/:jobId", async (request, response, next) => {
    try {
      if (!updaterClient) throw domainError(503, "UPDATER_NOT_CONFIGURED", "Servitor is not configured");
      const jobId = String(request.params.jobId ?? "");
      if (!/^neptune-[0-9]+-[a-f0-9]{16}$/.test(jobId)) throw domainError(400, "NEPTUNE_JOB_INVALID", "Backup initialization job ID is invalid");
      response.json(await updaterClient.neptuneInitialization(jobId));
    } catch (error) { next(error); }
  });
  app.put("/api/v1/neptune/schedule", requireSameOrigin, (_req, res) => {
    res.status(426).json({ message: "Use the service backup policy with a revision and request ID" });
  });
  app.post("/api/v1/neptune/runs", requireSameOrigin, (_req, res) => {
    res.status(426).json({ message: "Use the scoped policy run endpoint with a stable request ID" });
  });
  app.post("/api/v1/neptune/update/check", requireSameOrigin, (_request, response) => {
    response.status(403).json({ message: "Check backup worker releases with sudo servitor tui on the host" });
  });
  app.post("/api/v1/neptune/unlink", requireSameOrigin, async (request, response, next) => {
    try {
      if (!updaterClient) throw domainError(503, "UPDATER_NOT_CONFIGURED", "Servitor is not configured");
      const job = await updaterClient.unlinkNeptune(request.body?.request_id);
      store.audit({ actor: "operator", action: "neptune.unlink", target: String(job.id ?? "accepted") });
      response.status(202).json(job);
    } catch (error) { next(error); }
  });
  app.post("/api/v1/neptune/update/install", requireSameOrigin, (_request, response) => {
    response.status(403).json({ message: "Update the backup worker with sudo servitor tui on the host" });
  });

  app.get("/api/v1/vault-file", (_request, response, next) => {
    try {
      store.audit({ actor: "operator", action: "vault.export" });
      const vault = store.createPortableSnapshot();
      response.set({
        "Content-Type": "application/vnd.exocortex.volt",
        "Content-Disposition": "attachment; filename=\"personal.volt\"",
        "Content-Length": String(vault.byteLength),
        "Cache-Control": "no-store",
      });
      response.send(vault);
    } catch (error) { next(error); }
  });

  app.get("/api/v1/vault-file/info", (_request, response, next) => {
    try { response.json(store.getPortableVaultInfo()); } catch (error) { next(error); }
  });

  app.post("/api/v1/vault-file/inspect", requireSameOrigin, vaultUpload.single("file"), (request, response, next) => {
    try {
      if (!request.file) throw domainError(400, "VAULT_FILE_REQUIRED", "Select a personal.volt file");
      const digest = createHash("sha256").update(request.file.buffer).digest("hex");
      const info = store.inspectPortableSnapshot(request.file.buffer);
      store.audit({ actor: "operator", action: "vault.inspect", target: digest, details: { bytes: request.file.size } });
      response.json({ digest, info, filename: request.file.originalname, bytes: request.file.size });
    } catch (error) { next(error); }
  });

  app.post("/api/v1/vault-file/restore", requireSameOrigin, vaultUpload.single("file"), (request, response, next) => {
    try {
      if (!request.file) throw domainError(400, "VAULT_FILE_REQUIRED", "Select a personal.volt file");
      const digest = createHash("sha256").update(request.file.buffer).digest("hex");
      if (request.body?.digest !== digest) {
        throw domainError(409, "VAULT_FILE_CHANGED", "The personal.volt file differs from the inspected file");
      }
      const result = store.restorePortableSnapshot(request.file.buffer, {
        accessKey: request.body?.access_key,
        digest,
      });
      response.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: "strict", secure: secureCookies, path: "/" });
      response.json({ restored: true, ...result });
    } catch (error) { next(error); }
  });

  app.get("/api/v1/backup", async (_request, response, next) => {
    try {
      store.audit({ actor: "operator", action: "backup.export" });
      const archive = await currentBackup();
      response.set({
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="volt-backup-${new Date().toISOString().slice(0, 10)}.zip"`,
        "Content-Length": String(archive.byteLength),
      });
      response.send(Buffer.from(archive));
    } catch (error) { next(error); }
  });
  app.post("/api/v1/backup/inspect", requireSameOrigin, backupUpload.single("file"), (request, response, next) => {
    try {
      if (!request.file) throw domainError(400, "BACKUP_REQUIRED", "Select a Volt backup ZIP");
      const inspected = parseBackupArchive(request.file.buffer);
      store.audit({ actor: "operator", action: "backup.inspect", target: inspected.digest, details: { bytes: request.file.size } });
      response.json({ digest: inspected.digest, manifest: inspected.manifest, filename: request.file.originalname, bytes: request.file.size });
    } catch (error) { next(error); }
  });
  app.post("/api/v1/backup/restore", requireSameOrigin, backupUpload.single("file"), (request, response, next) => {
    try {
      if (!request.file) throw domainError(400, "BACKUP_REQUIRED", "Select a Volt backup ZIP");
      const inspected = parseBackupArchive(request.file.buffer);
      if (request.body?.digest !== inspected.digest) {
        throw domainError(409, "BACKUP_CHANGED", "The backup differs from the inspected archive");
      }
      const result = store.restoreBackup(inspected, { accessKey: request.body?.access_key || null });
      response.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: "strict", secure: secureCookies, path: "/" });
      response.json({ restored: true, ...result });
    } catch (error) { next(error); }
  });

  app.use("/api/v1", (request, _response, next) => {
    next(domainError(404, "NOT_FOUND", `No route for ${request.method} ${request.path}`));
  });

  app.get("/robots.txt", (_request, response) => response.type("text/plain").send("User-agent: *\nDisallow: /\n"));
  if (distDir && existsSync(distDir)) {
    app.use(express.static(distDir, { etag: false, lastModified: false, maxAge: 0 }));
    app.get(["/", "/dashboard", "/vault", "/trash", "/shared", "/audit", "/settings", "/docs", "/documentation", "/share/:shareId"], (_request, response) => response.sendFile("index.html", { root: distDir }));
  }

  app.use((request, _response, next) => next(domainError(404, "NOT_FOUND", `No route for ${request.method} ${request.path}`)));
  app.use((error, request, response, _next) => apiError(response, error, request.requestId));

  return app;
}
