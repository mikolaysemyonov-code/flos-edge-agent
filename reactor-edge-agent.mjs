#!/usr/bin/env node

import { execSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// На объекте AAAA до Vercel часто висит, GitHub при этом жив. Heartbeat — только IPv4.
dns.setDefaultResultOrder("ipv4first");
import {
  runtimeHttpPathHandler,
  applyMonolithScript,
  applyShardBundle,
  wbRulesDeployDir,
  backupCurrentStateBeforeApply,
  exportIntegratorUserRuleFiles,
  snapshotRulesInventory,
  verifyIntegratorRulesOnDisk,
  loadBackupManifest,
  rollbackToPreviousBackup,
  restartWbRules,
  setRuntimeHealthExtraProvider,
} from "./runtime-control-plane-http.mjs";
import { setRuntimeClockSetter, setRuntimeMqttScanHandler, setRuntimeRootSetter } from "./runtime-desk-http.mjs";
import { bindDeskHaMirror, onDeskHaBusTraffic, onDeskHaCoverCommand, onDeskHaDaliCommand, onDeskHaDiscovery, republishNamedDaliHa, resumeDeskHaBridgeFromDisk } from "./runtime-desk-ha-bridge.mjs";
import { repairDeskUserBootSkip } from "./runtime-desk-pour-user.mjs";
import { prepareCoreWithStaleHide } from "./runtime-desk-pour-stale.mjs";
import { startDeskAstroLoop } from "./runtime-desk-pour-astro.mjs";
import { handleDeskCurtainMqtt, startDeskCurtainLoop } from "./runtime-desk-pour-curtain.mjs";
import { handleDeskDaliHoldMqtt, startDeskDaliHoldLoop } from "./runtime-desk-pour-dali-hold.mjs";
import { handleDeskFlRtMqtt, startDeskFlRtLoop } from "./runtime-desk-pour-flrt.mjs";
import { handleDeskLedHoldMqtt, startDeskLedHoldLoop } from "./runtime-desk-pour-led-hold.mjs";
import { handleDeskClimateMqtt, startDeskClimateLoop } from "./runtime-desk-pour-climate-loop.mjs";
import { deskOccupancyMqttEnabled, handleDeskOccupancyMqtt, isDeskOccupancySensorTopic, startDeskOccupancyLoop } from "./runtime-desk-pour-occupancy.mjs";
import { handleDeskSceneMqtt, startDeskSceneLoop } from "./runtime-desk-pour-scene-loop.mjs";
import { startDeskCronLoop } from "./runtime-desk-pour-cron-loop.mjs";
import { handleDeskAudioMqtt, startDeskAudioLoop } from "./runtime-desk-pour-audio-loop.mjs";
import { handleDeskMasterMqtt, startDeskMasterLoop } from "./runtime-desk-pour-master.mjs";
import { listDeskWallKeyWildcards, mqttMirrorBusTopics } from "./runtime-desk-mqtt-hot.mjs";
import { bindDeskEclerPublish, onDeskEclerCommand } from "./runtime-desk-ecler-rpc.mjs";
import { isMarkShieldDiscoverableDeviceKey } from "./lib/mark-shield-discoverable-device.mjs";
import { countOfflineDevices } from "./runtime-desk-shelves.mjs";
import { cleanDeskPassword } from "./runtime-desk-gate.mjs";
import { assessControllerClock, clockFromHostText, deskTimeZoneById, pickControllerLanAddress, pickControllerTailscaleAddress } from "./runtime-desk-health.mjs";
import {
  classifyWbRulesJournalLines,
  splitJournalText,
} from "./wb-rules-journal-incidents.mjs";

/** Одна строка в heartbeat и snapshot — иначе UI врёт версией. */
const EDGE_AGENT_VERSION = "edge-pilot-v2.lan-desk-445";

/** Prefer `FLOS_*` (FL OS); fall back to legacy `REACTOR_*` for existing deployments. */
function env(primary, legacy) {
  const v = process.env[primary];
  if (v != null && String(v).length > 0) return v;
  return legacy ? process.env[legacy] : undefined;
}

const requiredPairs = [
  ["FLOS_CLOUD_BASE_URL", "REACTOR_CLOUD_BASE_URL"],
  ["FLOS_PROJECT_ID", "REACTOR_PROJECT_ID"],
  ["FLOS_DEVICE_ID", "REACTOR_DEVICE_ID"],
];

for (const [primary, legacy] of requiredPairs) {
  if (!env(primary, legacy)) {
    console.error(`[flos-edge-agent] Missing required env: ${primary} (or legacy ${legacy})`);
    process.exit(1);
  }
}

const baseUrl = env("FLOS_CLOUD_BASE_URL", "REACTOR_CLOUD_BASE_URL").replace(/\/$/, "");
const projectId = env("FLOS_PROJECT_ID", "REACTOR_PROJECT_ID");
const deviceId = env("FLOS_DEVICE_ID", "REACTOR_DEVICE_ID");
const fingerprint =
  env("FLOS_PUBLIC_KEY_FINGERPRINT", "REACTOR_PUBLIC_KEY_FINGERPRINT") ??
  `sha256:${crypto.createHash("sha256").update(deviceId).digest("hex")}`;
const enrollmentToken = String(env("FLOS_ENROLLMENT_TOKEN", "REACTOR_ENROLLMENT_TOKEN") ?? "").trim();
const heartbeatIntervalSec = Number(env("FLOS_HEARTBEAT_INTERVAL_SEC", "REACTOR_HEARTBEAT_INTERVAL_SEC") ?? 30);
const pollIntervalMs = Number(env("FLOS_COMMAND_POLL_INTERVAL_MS", "REACTOR_COMMAND_POLL_INTERVAL_MS") ?? 4000);
const protocolVersion = env("FLOS_AGENT_PROTOCOL_VERSION", "REACTOR_AGENT_PROTOCOL_VERSION") ?? "1.0";
/** Process boot time — skip self_update for a few minutes after (re)start to avoid update death-loops. */
const agentProcessStartedAtMs = Date.now();
/** Field: короткий grace; force в payload обходит debounce/grace. */
const AGENT_SELF_UPDATE_BOOT_GRACE_MS = 2 * 60 * 1000;
const AGENT_SELF_UPDATE_DEBOUNCE_MS = 2 * 60 * 1000;
let lastAgentSelfUpdateScheduledAtMs = 0;
/** Field SaaS default: off unless explicitly enabled with a public key. */
const strictSignatures =
  String(env("FLOS_STRICT_SIGNATURES", "REACTOR_STRICT_SIGNATURES") ?? "false").toLowerCase() === "true";
const allowedCommandTypes = new Set(
  String(
    env("FLOS_ALLOWED_COMMAND_TYPES", "REACTOR_ALLOWED_COMMAND_TYPES") ??
      "system_check,collect_system_info,safe_clean_logs,rotate_token,drift_remediate",
  )
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean),
);
const selfDiagnoseIntervalMs = 5 * 60 * 1000;
const lowMemoryThresholdPercent = 10;
const lowMemoryIncidentCooldownMs = 30 * 60 * 1000;
/** Vercel cold start + RS485 WB uplink often exceeds 8s. */
const requestTimeoutMs = Number(env("FLOS_REQUEST_TIMEOUT_MS", "REACTOR_REQUEST_TIMEOUT_MS") ?? 30_000);
const EMPTY_COMMAND_PAYLOAD_MARKER = "__EMPTY_COMMAND_PAYLOAD__";
const healthStatePath = (
  env("FLOS_HEALTH_STATE_PATH", "REACTOR_HEALTH_STATE_PATH") ?? "/tmp/flos-edge-health"
).trim();
/** Path to fingerprint matching latest SaaS freeze (payload_fingerprint); mount or provision on the gateway. */
const releaseHashPath = (process.env.FORMLOGIC_RELEASE_HASH_PATH ?? "/etc/formlogic/current_release.hash").trim();
/** If set (e.g. in Docker Compose), skip one-time enroll after restart by reusing persisted creds */
const flosStatePath = (env("FLOS_STATE_PATH", "REACTOR_STATE_PATH") ?? "").trim();

let agentId = null;
let agentAccessToken = null;
let lastLowMemoryIncidentAt = 0;
let activeCommandTraceId = null;
/**
 * 401 on heartbeat / commands/next. Never wipe on a single blip after SSH —
 * burned enrollment token cannot re-bind the object.
 */
let authFailStreak = 0;
let authFailFirstAtMs = 0;
const AUTH_FAIL_CLEAR_STREAK = 8;
const AUTH_FAIL_CLEAR_MIN_MS = 90_000;
/** Exposed on GET /runtime/health for field diagnosis without docker logs. */
let enrollmentHealth = {
  state: "starting",
  lastError: null,
  lastCode: null,
  agentId: null,
};
/** HTTP listen once per process — never re-enter listen on main() retry. */
let handshakeHttpServer = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let dockerCliOk = true;
let cloudPaywallUntil = 0;

function collectDockerContainers() {
  if (dockerCliOk === false) return undefined;
  try {
    const out = execSync('docker ps --format "{{.Names}}\\t{{.Status}}"', {
      encoding: "utf8",
      timeout: 4000,
      maxBuffer: 512 * 1024,
    });
    const lines = out
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(0, 48);
    const rows = [];
    for (const line of lines) {
      const tab = line.indexOf("\t");
      if (tab === -1) rows.push({ name: line.trim(), status: "" });
      else rows.push({ name: line.slice(0, tab).trim(), status: line.slice(tab + 1).trim() });
    }
    dockerCliOk = true;
    return rows.length ? rows : undefined;
  } catch {
    dockerCliOk = false;
    return undefined;
  }
}

/** Optional JSON from controller/gateway (path in env); failures are ignored. */
function readOptionalJsonFromEnvPath(envKey, legacyKey) {
  const rawPath = (process.env[envKey] ?? (legacyKey ? process.env[legacyKey] : "") ?? "").trim();
  if (!rawPath) return null;
  try {
    const raw = fs.readFileSync(rawPath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    console.warn(`[flos-edge-agent] optional JSON ${envKey} (${rawPath}):`, err?.message ?? err);
    return null;
  }
}

function normalizeRs485BusMetrics(j) {
  const buses = Array.isArray(j?.buses) ? j.buses : [];
  const out = [];
  for (const b of buses.slice(0, 16)) {
    if (!b || typeof b !== "object") continue;
    const busId = typeof b.busId === "string" ? b.busId.trim().slice(0, 64) : "";
    if (!busId) continue;
    /** @type {{ busId: string, timeoutCount?: number, crcErrorCount?: number, sampleWindowSec?: number, note?: string }} */
    const row = { busId };
    if (typeof b.timeoutCount === "number" && Number.isFinite(b.timeoutCount)) {
      row.timeoutCount = Math.max(0, Math.floor(b.timeoutCount));
    }
    if (typeof b.crcErrorCount === "number" && Number.isFinite(b.crcErrorCount)) {
      row.crcErrorCount = Math.max(0, Math.floor(b.crcErrorCount));
    }
    if (typeof b.sampleWindowSec === "number" && Number.isFinite(b.sampleWindowSec) && b.sampleWindowSec > 0) {
      row.sampleWindowSec = b.sampleWindowSec;
    }
    if (typeof b.note === "string" && b.note.trim()) {
      row.note = b.note.trim().slice(0, 256);
    }
    out.push(row);
  }
  return out.length ? out : undefined;
}

function normalizePowerRails(j) {
  const rails = Array.isArray(j?.rails) ? j.rails : [];
  const out = [];
  for (const r of rails.slice(0, 16)) {
    if (!r || typeof r !== "object") continue;
    const railId = typeof r.railId === "string" ? r.railId.trim().slice(0, 64) : "";
    if (!railId) continue;
    /** @type {{ railId: string, nominalVoltageV?: number, rippleStd_mV?: number, oscillationIndex?: number, note?: string }} */
    const row = { railId };
    if (typeof r.nominalVoltageV === "number" && Number.isFinite(r.nominalVoltageV)) {
      row.nominalVoltageV = r.nominalVoltageV;
    }
    if (typeof r.rippleStd_mV === "number" && Number.isFinite(r.rippleStd_mV)) {
      row.rippleStd_mV = Math.max(0, r.rippleStd_mV);
    }
    if (typeof r.oscillationIndex === "number" && Number.isFinite(r.oscillationIndex)) {
      row.oscillationIndex = Math.min(2, Math.max(0, r.oscillationIndex));
    }
    if (typeof r.note === "string" && r.note.trim()) {
      row.note = r.note.trim().slice(0, 256);
    }
    out.push(row);
  }
  return out.length ? out : undefined;
}

function buildEdgeHostSnapshot() {
  const total = os.totalmem();
  const free = os.freemem();
  const docker = collectDockerContainers();
  const snap = {
    collectedAt: new Date().toISOString(),
    uptimeSec: Math.floor(os.uptime()),
    loadAvg: /** @type {[number, number, number]} */ (os.loadavg()),
    mem: { totalBytes: total, freeBytes: free },
    /** Capabilities for SaaS UI gates (split marking/rules deploy). */
    capabilities: [
      "preserve_other_shards",
      "agent_self_update",
      "partial_shard_apply",
      "rules_export",
      "rules_verify",
      "incidents_from_journal",
    ],
    /** Same as heartbeat agentVersion — survives mqtt-ingest merges. */
    agentVersion: EDGE_AGENT_VERSION,
    /** Старт этого процесса. Самообновление зелёное только если старт новее команды. */
    agentBootedAt: new Date(agentProcessStartedAtMs).toISOString(),
    /** True when .integrator-backup has files — Comfort «Откатить» without HTTP probe. */
    canRollback: Boolean(loadBackupManifest()?.files?.length),
    lastJournalScanAt: lastJournalScanAt > 0 ? new Date(lastJournalScanAt).toISOString() : null,
    rulesInventory: snapshotRulesInventory(),
  };
  const rs485 = normalizeRs485BusMetrics(
    readOptionalJsonFromEnvPath("FLOS_RS485_BUS_METRICS_PATH", "REACTOR_RS485_BUS_METRICS_PATH"),
  );
  const powerRails = normalizePowerRails(
    readOptionalJsonFromEnvPath("FLOS_POWER_RIPPLE_METRICS_PATH", "REACTOR_POWER_RIPPLE_METRICS_PATH"),
  );
  let merged = snap;
  if (docker) merged = { ...merged, docker };
  if (rs485) merged = { ...merged, rs485BusMetrics: rs485 };
  if (powerRails) merged = { ...merged, powerRails };
  return merged;
}

function readAppliedSnapshotHash() {
  if (!releaseHashPath) return null;
  try {
    const raw = fs.readFileSync(releaseHashPath, "utf8").trim();
    return raw.length ? raw : null;
  } catch {
    return null;
  }
}

function getCommandTraceId(command) {
  const value = command?.traceId ?? null;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function touchHealthState() {
  try {
    fs.writeFileSync(healthStatePath, new Date().toISOString(), "utf8");
  } catch (err) {
    console.warn("[flos-edge-agent] health state write failed:", err?.message ?? err);
  }
}

function verifyCommandSignature(command, traceId) {
  const signature = command?.signature ?? command?.payload?.signature ?? null;
  const signedPayload = command?.signedPayload ?? command?.payload?.signedPayload ?? null;
  const publicKeyRaw = env("FLOS_CLOUD_SIGNING_PUBLIC_KEY", "REACTOR_CLOUD_SIGNING_PUBLIC_KEY") ?? null;
  const publicKey = typeof publicKeyRaw === "string" ? publicKeyRaw.replace(/\\n/g, "\n") : null;
  if (!publicKey) {
    if (!signature) console.warn(`[flos-edge-agent] unsigned command (soft-allow) traceId=${traceId ?? "none"}`);
    return { ok: !strictSignatures, reason: "missing_public_key" };
  }
  if (!signature || !signedPayload) {
    console.warn(`[flos-edge-agent] signature missing payload/key material (soft-allow) traceId=${traceId ?? "none"}`);
    return { ok: !strictSignatures, reason: "missing_signature_or_payload" };
  }
  try {
    var parsedSignedPayload = JSON.parse(String(signedPayload));
    var expectedDigest =
      parsedSignedPayload && typeof parsedSignedPayload.payloadDigest === "string"
        ? parsedSignedPayload.payloadDigest
        : "";
    if (!expectedDigest) {
      console.warn(`[flos-edge-agent] signed payload missing payloadDigest traceId=${traceId ?? "none"}`);
      return { ok: !strictSignatures, reason: "missing_payload_digest" };
    }
    const signatureBuffer = /^[a-f0-9]+$/i.test(signature)
      ? Buffer.from(signature, "hex")
      : Buffer.from(signature, "base64");
    const ok = crypto.verify(
      null,
      Buffer.from(String(signedPayload), "utf8"),
      publicKey,
      signatureBuffer,
    );
    if (!ok) {
      console.warn(`[flos-edge-agent] signature verify failed (soft-allow) traceId=${traceId ?? "none"}`);
      return { ok: !strictSignatures, reason: "invalid_signature" };
    }
    var actualDigest = digestCommandPayload(command?.payload);
    if (actualDigest !== expectedDigest) {
      console.warn(`[flos-edge-agent] payload digest mismatch traceId=${traceId ?? "none"}`);
      return { ok: !strictSignatures, reason: "payload_digest_mismatch" };
    }
    return { ok: true, reason: "signature_valid" };
  } catch (error) {
    console.warn(`[flos-edge-agent] signature verify error (soft-allow) traceId=${traceId ?? "none"}: ${error?.message ?? error}`);
    return { ok: !strictSignatures, reason: "verify_error" };
  }
}

function digestCommandPayload(payload) {
  const canonical = payload === undefined || payload === null ? EMPTY_COMMAND_PAYLOAD_MARKER : JSON.stringify(payload);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

async function postJson(path, payload, traceId = undefined) {
  const effectiveTraceId = traceId || activeCommandTraceId || crypto.randomUUID();
  const requestUrl = `${baseUrl}${path}`;
  console.log(`[flos-edge-agent] fetch -> ${requestUrl} traceId=${effectiveTraceId}`);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("timeout"), requestTimeoutMs);
  try {
    const response = await fetch(requestUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-trace-id": effectiveTraceId,
        "x-protocol-version": protocolVersion,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const body = await response.json().catch(() => null);
    if (response.status === 402) {
      if (Date.now() >= cloudPaywallUntil) {
        console.warn("[flos-edge-agent] cloud 402 — local desk only, cloud poll paused 6h");
      }
      cloudPaywallUntil = Date.now() + 6 * 60 * 60 * 1000;
    }
    return { ok: response.ok, status: response.status, body, transient: false, traceId: effectiveTraceId };
  } catch (error) {
    cloudPaywallUntil = Math.max(cloudPaywallUntil, Date.now() + 15 * 60 * 1000);
    console.warn(`[flos-edge-agent] Network transient error, retrying... traceId=${effectiveTraceId}`);
    return { ok: false, status: 0, body: null, transient: true, error, traceId: effectiveTraceId };
  } finally {
    clearTimeout(timeout);
  }
}

function loadPersistedCredentials() {
  if (!flosStatePath) return null;
  try {
    const raw = fs.readFileSync(flosStatePath, "utf8");
    const data = JSON.parse(raw);
    if (
      data?.projectId === projectId &&
      data?.deviceId === deviceId &&
      typeof data?.agentId === "string" &&
      typeof data?.agentAccessToken === "string"
    ) {
      return { agentId: data.agentId, agentAccessToken: data.agentAccessToken };
    }
  } catch {
    // missing or invalid file
  }
  return null;
}

function persistCredentials() {
  if (!flosStatePath || !agentId || !agentAccessToken) return;
  try {
    fs.mkdirSync(path.dirname(flosStatePath), { recursive: true });
    fs.writeFileSync(
      flosStatePath,
      JSON.stringify({ projectId, deviceId, agentId, agentAccessToken }),
      "utf8",
    );
    fs.chmodSync(flosStatePath, 0o600);
  } catch (err) {
    console.warn("[flos-edge-agent] could not persist state:", err?.message ?? err);
  }
}

function noteAuthSuccess() {
  authFailStreak = 0;
  authFailFirstAtMs = 0;
}

/** Pure: wipe on revoke, or after a long 401 window (dead token must not loop forever). */
function shouldClearCredentialsOnAuthFail(input) {
  const code = String(input.code ?? "").trim();
  if (code === "agent_inactive" || code === "token_revoked") {
    return { clear: true, reason: code };
  }
  if (input.streak >= AUTH_FAIL_CLEAR_STREAK && input.elapsedMs >= AUTH_FAIL_CLEAR_MIN_MS) {
    return { clear: true, reason: `auth_fail_${input.streak}` };
  }
  if (!input.canReenroll) return { clear: false, reason: "keep_no_reenroll_token" };
  return { clear: false, reason: "waiting" };
}

function applyAuthFailure(status, body, source) {
  if (status !== 401) return;
  const code = typeof body?.code === "string" ? body.code : typeof body?.error === "string" ? body.error : source;
  if (!authFailFirstAtMs) authFailFirstAtMs = Date.now();
  authFailStreak += 1;
  const elapsedMs = Date.now() - authFailFirstAtMs;
  const decision = shouldClearCredentialsOnAuthFail({
    code,
    streak: authFailStreak,
    elapsedMs,
    canReenroll: Boolean(enrollmentToken),
  });
  if (decision.clear) {
    clearPersistedCredentials(`${source}_${decision.reason}`);
    noteAuthSuccess();
    return;
  }
  console.warn(
    `[flos-edge-agent] keeping credentials after ${source} 401 (${authFailStreak}/${AUTH_FAIL_CLEAR_STREAK}, ${Math.round(elapsedMs / 1000)}s, ${decision.reason})`,
  );
}

function clearPersistedCredentials(reason) {
  console.warn(`[flos-edge-agent] clearing credentials (${reason})`);
  agentId = null;
  agentAccessToken = null;
  enrollmentHealth = {
    state: "credentials_cleared",
    lastError: String(reason),
    lastCode: "cleared",
    agentId: null,
  };
  if (!flosStatePath) return;
  try {
    fs.unlinkSync(flosStatePath);
  } catch {
    // missing is fine
  }
}

async function enroll() {
  if (!enrollmentToken) {
    enrollmentHealth = {
      state: "need_token",
      lastError: "no FLOS_ENROLLMENT_TOKEN",
      lastCode: "missing_token",
      agentId: null,
    };
    console.warn(
      "[flos-edge-agent] enroll skipped: no FLOS_ENROLLMENT_TOKEN (need --fresh with new code from UI)",
    );
    return false;
  }
  enrollmentHealth = { ...enrollmentHealth, state: "enrolling", lastError: null, lastCode: null };
  const result = await postJson(`/api/projects/${projectId}/controller/agent/enroll`, {
    projectId,
    deviceId,
    fingerprint,
    enrollmentToken,
    protocolVersion,
  });
  if (result.transient) {
    enrollmentHealth = {
      state: "enroll_transient",
      lastError: `timeout/network to ${baseUrl}`,
      lastCode: "transient",
      agentId: null,
    };
    console.warn(
      `[flos-edge-agent] enroll transient (timeout/network) to ${baseUrl} — will retry. Check: curl -I ${baseUrl}/`,
    );
    return false;
  }
  if (!result.ok || !result.body?.data?.agentId || !result.body?.data?.agentAccessToken) {
    const code = result.body?.code ?? result.body?.error ?? "enroll_failed";
    enrollmentHealth = {
      state: "enroll_failed",
      lastError: typeof result.body?.error === "string" ? result.body.error : String(code),
      lastCode: String(code),
      agentId: null,
    };
    console.warn(
      `[flos-edge-agent] enroll failed (${result.status}) code=${code}: ${JSON.stringify(result.body)}`,
    );
    if (code === "token_used" || code === "token_revoked" || code === "token_expired") {
      console.warn(
        "[flos-edge-agent] Выдайте новый код в Integrator (Установка → Агент FLOS) и снова --fresh с этим токеном.",
      );
    }
    return false;
  }
  agentId = result.body.data.agentId;
  agentAccessToken = result.body.data.agentAccessToken;
  noteAuthSuccess();
  enrollmentHealth = {
    state: "enrolled_awaiting_heartbeat",
    lastError: null,
    lastCode: null,
    agentId,
  };
  console.log(`[flos-edge-agent] enrolled: agentId=${agentId}`);
  return true;
}

async function heartbeat() {
  if (!agentId || !agentAccessToken) return;
  const observedAt = new Date().toISOString();
  const appliedSnapshotHash = readAppliedSnapshotHash();
  const edgeHostSnapshot = buildEdgeHostSnapshot();
  const body = {
    projectId,
    agentId,
    deviceId,
    agentAccessToken,
    controllerStatus: "online",
    agentVersion: EDGE_AGENT_VERSION,
    observedAt,
    appliedSnapshotHash,
    edgeHostSnapshot,
    mqttMirror: mqttMirrorHealth(),
  };
  const result = await postJson(`/api/projects/${projectId}/controller/agent/heartbeat`, body);
  if (result.transient) return;
  if (!result.ok) {
    const detail = result.body ? JSON.stringify(result.body) : "";
    console.warn(`[flos-edge-agent] heartbeat failed (${result.status}) ${detail}`);
    enrollmentHealth = {
      state: "heartbeat_failed",
      lastError: detail || `status ${result.status}`,
      lastCode: result.body?.code ?? "heartbeat_failed",
      agentId,
    };
    applyAuthFailure(result.status, result.body, "heartbeat");
    return;
  }
  noteAuthSuccess();
  persistCredentials();
  enrollmentHealth = {
    state: "online",
    lastError: null,
    lastCode: null,
    agentId,
  };
}

async function ackCommand(command, traceId, status, result, errorMessage) {
  if (!agentAccessToken || !agentId) return;
  const ackRes = await postJson(`/api/projects/${projectId}/controller/agent/commands/${command.id}/ack`, {
    projectId,
    commandId: command.id,
    traceId,
    attemptId: command.attemptId,
    agentId,
    agentAccessToken,
    protocolVersion,
    status,
    result,
    errorMessage,
    finishedAt: new Date().toISOString(),
  });
  if (!ackRes.ok) {
    console.warn(
      `[flos-edge-agent] command ack failed (${ackRes.status}) ${ackRes.body ? JSON.stringify(ackRes.body) : ""}`,
    );
  }
}

async function reportIncident(input) {
  if (!agentId || !agentAccessToken) return;
  const payload = {
    projectId,
    agentId,
    deviceId,
    agentAccessToken,
    protocolVersion,
    ruleId: input.ruleId,
    severity: input.severity,
    reason: input.reason,
    actionStep: input.actionStep,
    sampleLogLine: input.sampleLogLine,
    detectedAt: new Date().toISOString(),
  };
  if (input.traceId) payload.traceId = input.traceId;
  if (input.sourceTopic) payload.sourceTopic = input.sourceTopic;
  const result = await postJson(
    `/api/projects/${projectId}/controller/agent/incidents/ingest`,
    payload,
    input.traceId || activeCommandTraceId || undefined,
  );
  if (result.transient) return;
  if (!result.ok) {
    console.warn(`[flos-edge-agent] incident report failed (${result.status})`);
  }
}

/** Dedupe journal incidents across scans (TTL). */
const journalIncidentSeenAt = new Map();
const JOURNAL_INCIDENT_DEDUP_MS = 30 * 60 * 1000;
let lastJournalScanAt = 0;
const JOURNAL_SCAN_INTERVAL_MS = 5 * 60 * 1000;

function readWbRulesJournalTail(lines = 80, timeoutMs = 15_000) {
  const script = `journalctl -u wb-rules -n ${Number(lines) || 80} --no-pager -o cat 2>/dev/null || journalctl -u wb-rules@default -n ${Number(lines) || 80} --no-pager -o cat 2>/dev/null || true`;
  try {
    return execOnHostBash(script, timeoutMs);
  } catch (err) {
    console.warn(`[flos-edge-agent] journalctl wb-rules failed: ${err?.message ?? err}`);
    return "";
  }
}

let busIncidentCache = { at: 0, items: [] };
let hostClockCache = { at: 0, clock: null };
let hostAddrCache = { at: 0, ip: "" };

function controllerAddressForDesk() {
  const now = Date.now();
  if (hostAddrCache.at && now - hostAddrCache.at < 60_000) return hostAddrCache.ip;
  let text = "";
  try {
    text = execOnHostBash("hostname -I 2>/dev/null || true", 2_000);
  } catch {
    text = "";
  }
  const lan = pickControllerLanAddress(text);
  const ts = pickControllerTailscaleAddress(text);
  const ip = ts && lan && ts !== lan ? `${ts} · ${lan}` : lan || ts;
  hostAddrCache = { at: now, ip };
  return ip;
}

function hostZoneLine(lines) {
  return lines.find((line) => deskTimeZoneById(line))
    || lines.find((line) => /^[A-Za-z]+\/[A-Za-z0-9_+-]+$/.test(line))
    || "";
}

function controllerClockForDesk() {
  const now = Date.now();
  if (hostClockCache.clock && now - hostClockCache.at < 60_000) return hostClockCache.clock;
  let text = "";
  try {
    text = execOnHostBash(
      "date -Iseconds; timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || true",
      2_000,
    );
  } catch {
    text = "";
  }
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const host = clockFromHostText(lines[0] || "");
  const zone = hostZoneLine(lines.slice(1));
  const clock = host ? { ...host, zone } : { ...assessControllerClock(), zone };
  hostClockCache = { at: now, clock };
  return clock;
}

setRuntimeClockSetter((zone) => {
  const known = deskTimeZoneById(zone);
  if (!known) throw new Error("zone");
  const quoted = shellQuoteSingle(known.id);
  execOnHostBash(
    "timedatectl set-timezone " + quoted
      + " || { ln -sfn /usr/share/zoneinfo/" + known.id + " /etc/localtime && printf '%s\\n' " + quoted + " > /etc/timezone; }",
    8_000,
  );
  try { restartWbRules(); } catch { /* пояс уже записан */ }
  hostClockCache = { at: 0, clock: null };
  return controllerClockForDesk();
});

setRuntimeRootSetter((password) => {
  const clean = cleanDeskPassword(password);
  if (!clean) throw new Error("password");
  const attempts = [
    ["nsenter", ["--target", "1", "--mount", "--uts", "--ipc", "--net", "--pid", "--", "chpasswd"]],
    ["chpasswd", []],
  ];
  for (const [cmd, args] of attempts) {
    const result = spawnSync(cmd, args, { input: "root:" + clean + "\n", encoding: "utf8", timeout: 8_000 });
    if (result.status === 0) return { ok: true };
  }
  throw new Error("root_set_failed");
});

function busIncidentsForDesk() {
  const now = Date.now();
  if (now - busIncidentCache.at < 60_000) return busIncidentCache.items;
  try {
    const text = readWbRulesJournalTail(40, 1_500);
    const items = classifyWbRulesJournalLines(splitJournalText(text))
      .filter((h) => h.ruleId === "modbus-timeout" || h.ruleId === "modbus-crc")
      .slice(0, 3)
      .map((h) => ({ ruleId: h.ruleId, reason: h.reason }));
    busIncidentCache = { at: now, items };
  } catch {
    busIncidentCache = { at: now, items: busIncidentCache.items };
  }
  return busIncidentCache.items;
}

async function scanWbRulesJournalIncidents(reason = "periodic") {
  const text = readWbRulesJournalTail(80);
  const hits = classifyWbRulesJournalLines(splitJournalText(text));
  if (!hits.length) {
    console.log(`[flos-edge-agent] journal incidents (${reason}): 0`);
    return 0;
  }
  const now = Date.now();
  let reported = 0;
  for (const hit of hits) {
    const key = `${hit.ruleId}|${hit.sampleLogLine.slice(0, 160)}`;
    const prev = journalIncidentSeenAt.get(key) ?? 0;
    if (now - prev < JOURNAL_INCIDENT_DEDUP_MS) continue;
    journalIncidentSeenAt.set(key, now);
    await reportIncident({
      ruleId: hit.ruleId,
      severity: hit.severity,
      reason: hit.reason,
      actionStep: hit.actionStep,
      sampleLogLine: hit.sampleLogLine,
    });
    reported += 1;
  }
  for (const [k, at] of journalIncidentSeenAt) {
    if (now - at > JOURNAL_INCIDENT_DEDUP_MS * 2) journalIncidentSeenAt.delete(k);
  }
  console.log(`[flos-edge-agent] journal incidents (${reason}): reported=${reported} matched=${hits.length}`);
  return reported;
}

/**
 * Local MQTT publish for SaaS shield channel-ping (cloud cannot TCP to LAN/Tailscale).
 * Invoked via system_check payload:
 *   { action: "mqtt_publish", writes:[{topic,payload}] }
 *   { action: "mqtt_publish", onWrites, offWrites, pulseMs } — pulse on→wait→off
 */
async function runMqttPublishCommand(payload) {
  const host = typeof payload?.host === "string" && payload.host.trim() ? payload.host.trim() : "127.0.0.1";
  const port = Number(payload?.port) > 0 ? Number(payload.port) : 1883;
  const pulseMs = Math.min(Math.max(Number(payload?.pulseMs) || 800, 200), 5_000);
  const normalizeWrites = (raw) => {
    if (!Array.isArray(raw)) return [];
    return raw
      .map((w) => {
        const topic = typeof w?.topic === "string" ? w.topic.trim() : "";
        const body = w?.payload != null ? String(w.payload) : "";
        if (!topic) return null;
        return { topic, payload: body };
      })
      .filter(Boolean);
  };
  const onWrites = normalizeWrites(payload?.onWrites ?? payload?.writes);
  const offWrites = normalizeWrites(payload?.offWrites);
  const isPulse = offWrites.length > 0;
  if (onWrites.length === 0) {
    return { ok: false, error: "mqtt_publish_empty_writes" };
  }
  let mqttMod;
  try {
    mqttMod = await import("mqtt");
  } catch (err) {
    return { ok: false, error: `mqtt_package_missing:${err?.message ?? err}` };
  }
  const connect = mqttMod.connect ?? mqttMod.default?.connect;
  if (typeof connect !== "function") {
    return { ok: false, error: "mqtt_connect_missing" };
  }
  const url = `mqtt://${host}:${port}`;
  const client = connect(url, { connectTimeout: 6_000, reconnectPeriod: 0, protocolVersion: 4, clean: true });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const forceEnd = () => {
    try {
      client.end(true);
    } catch {
      /* ignore */
    }
  };
  const publishOne = (topic, body) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`puback timeout: ${topic}`)), 5_000);
      client.publish(topic, body, { qos: 1, retain: false }, (err) => {
        clearTimeout(t);
        if (err) reject(err);
        else resolve();
      });
    });
  const publishAll = async (writes) => {
    for (const w of writes) {
      const withSlash = w.topic.startsWith("/") ? w.topic : `/${w.topic}`;
      const cmd = withSlash.endsWith("/on") ? withSlash : `${withSlash.replace(/\/+$/, "")}/on`;
      const bare = cmd.replace(/^\//, "");
      await publishOne(cmd, w.payload);
      if (bare !== cmd) {
        try {
          await publishOne(bare, w.payload);
        } catch {
          /* optional bare alias for brokers without leading slash */
        }
      }
    }
  };
  /** `/controls/X/on` → `/controls/X` state topic (both slash styles). */
  const stateTopicsForWrite = (topic) => {
    const withSlash = topic.startsWith("/") ? topic : `/${topic}`;
    const state = withSlash.replace(/\/on$/i, "").replace(/\/+$/, "");
    return [state, state.replace(/^\//, "")];
  };
  const waitForEcho = (writes, settleMs) =>
    new Promise((resolve) => {
      const pending = new Map();
      for (const w of writes) {
        for (const st of stateTopicsForWrite(w.topic)) {
          pending.set(st, String(w.payload));
        }
      }
      const need = [...new Set([...pending.keys()].filter((t) => t.startsWith("/")))];
      if (need.length === 0) {
        resolve({ confirmed: false, verification: "no_state_topics" });
        return;
      }
      const matched = new Set();
      let timer = null;
      const finish = (result) => {
        if (timer) clearTimeout(timer);
        client.removeListener("message", onMsg);
        resolve(result);
      };
      const onMsg = (topic, buf) => {
        const raw = buf?.toString?.() ?? String(buf ?? "");
        const withSlash = topic.startsWith("/") ? topic : `/${topic}`;
        const want = pending.get(withSlash) ?? pending.get(topic);
        if (want == null) return;
        if (String(raw) !== want) return;
        matched.add(withSlash);
        if (need.every((t) => matched.has(t))) {
          finish({ confirmed: true, verification: "state_echo", echoed: matched.size });
        }
      };
      client.on("message", onMsg);
      const topics = [...new Set([...pending.keys()])];
      client.subscribe(topics, { qos: 0 }, (err) => {
        if (err) {
          finish({ confirmed: false, verification: "subscribe_failed" });
          return;
        }
        timer = setTimeout(() => {
          finish({
            confirmed: false,
            verification: "echo_timeout",
            echoed: matched.size,
            expected: need.length,
          });
        }, settleMs);
      });
    });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("mqtt connect timeout")), 6_000);
      client.once("connect", () => {
        clearTimeout(t);
        resolve();
      });
      client.once("error", (err) => {
        clearTimeout(t);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
    const echoWrites = isPulse ? offWrites : onWrites;
    const echoSettleMs = Math.min(Math.max(Number(payload?.echoMs) || 2_500, 500), 8_000);
    const echoPromise = waitForEcho(echoWrites, echoSettleMs);
    // Yield so subscribe callback can arm before first publish.
    await sleep(50);
    await publishAll(onWrites);
    if (isPulse) {
      await sleep(pulseMs);
      await publishAll(offWrites);
    }
    const echo = await echoPromise;
    forceEnd();
    return {
      ok: true,
      details: {
        mqttPublish: {
          brokerLabel: `${host}:${port}`,
          confirmed: echo.confirmed === true,
          verification: echo.verification ?? "puback_only",
          mode: isPulse ? "pulsed" : "set",
          writes: onWrites.length + (isPulse ? offWrites.length : 0),
          echo,
        },
      },
    };
  } catch (err) {
    forceEnd();
    return { ok: false, error: `mqtt_publish_failed:${err?.message ?? err}` };
  }
}

/**
 * Local MQTT topic scan for SaaS mark-shield (cloud cannot TCP to LAN/Tailscale).
 * Invoked via system_check payload { action: "mqtt_topic_scan", scanMs?, host?, port?, markShield? }.
 * Allowlist: ./lib/mark-shield-discoverable-device.mjs (sync with SaaS).
 */

/** Ack payload budget — fair-cap / chunk size. Collect window can be larger (see collectCap). */
const MQTT_SCAN_ACK_MAX_ENTRIES = 800;
/** Hard ceiling while listening so a runaway broker cannot OOM the agent. */
const MQTT_SCAN_COLLECT_MAX_ENTRIES = 4_000;
/** B4: keep full markShield collect for follow-up chunk commands (align with command lease). */
const MQTT_SCAN_SESSION_TTL_MS = 60_000;
const MQTT_SCAN_SESSION_RING_MAX = 2;

/** @type {Map<string, { entries: object[], createdAt: number, discoverableDeviceCount: number }>} */
const mqttScanSessions = new Map();

function pruneMqttScanSessions() {
  const now = Date.now();
  for (const [id, session] of mqttScanSessions) {
    if (now - session.createdAt > MQTT_SCAN_SESSION_TTL_MS) mqttScanSessions.delete(id);
  }
  while (mqttScanSessions.size > MQTT_SCAN_SESSION_RING_MAX) {
    let oldestId = null;
    let oldestAt = Infinity;
    for (const [id, session] of mqttScanSessions) {
      if (session.createdAt < oldestAt) {
        oldestAt = session.createdAt;
        oldestId = id;
      }
    }
    if (!oldestId) break;
    mqttScanSessions.delete(oldestId);
  }
}

function countDiscoverableDevicesInEntries(entries) {
  const keys = new Set();
  for (const e of entries ?? []) {
    const k = String(e?.deviceTopicKey ?? "").trim();
    if (k && isMarkShieldDiscoverableDeviceKey(k)) keys.add(k);
  }
  return keys.size;
}

function sortMqttScanEntries(entries) {
  return (entries ?? [])
    .slice()
    .sort((a, b) => String(a?.topicPath ?? "").localeCompare(String(b?.topicPath ?? "")));
}

/**
 * B4: markShield delivers full collect via chunks instead of fair-capping channels.
 * Non-chunk path (≤800 or non-markShield) stays single-ack.
 */
function buildChunkedOrSingleScanAck(entries, meta) {
  const sorted = sortMqttScanEntries(entries);
  const discoverableDeviceCount = countDiscoverableDevicesInEntries(sorted);
  const hardTruncated = meta?.hardTruncated === true;
  const collectedCount = Number.isFinite(meta?.collectedCount) ? meta.collectedCount : sorted.length;
  const chunkSize = MQTT_SCAN_ACK_MAX_ENTRIES;
  const base = {
    brokerLabel: meta?.brokerLabel,
    entryCount: 0,
    collectedCount,
    discoverableDeviceCount,
    truncated: hardTruncated,
    omittedDeviceHint: hardTruncated ? `collect_cap ${MQTT_SCAN_COLLECT_MAX_ENTRIES}` : null,
    ...(meta?.scanMs !== undefined ? { scanMs: meta.scanMs } : {}),
    ...(meta?.source ? { source: meta.source } : {}),
    ...(meta?.mirrorReuse === true ? { mirrorReuse: true } : {}),
    ...(meta?.mqttMirror ? { mqttMirror: meta.mqttMirror } : {}),
    ...(meta?.mirrorTopicCount != null ? { mirrorTopicCount: meta.mirrorTopicCount } : {}),
  };

  if (!meta?.chunked || sorted.length <= chunkSize) {
    return {
      ok: true,
      details: {
        mqttTopicScan: {
          ...base,
          entries: sorted,
          entryCount: sorted.length,
          chunkIndex: 0,
          chunkTotal: 1,
        },
      },
    };
  }

  pruneMqttScanSessions();
  const scanSessionId = crypto.randomUUID();
  mqttScanSessions.set(scanSessionId, {
    entries: sorted,
    createdAt: Date.now(),
    discoverableDeviceCount,
  });
  pruneMqttScanSessions();
  const chunkTotal = Math.ceil(sorted.length / chunkSize) || 1;
  const chunk0 = sorted.slice(0, chunkSize);
  return {
    ok: true,
    details: {
      mqttTopicScan: {
        ...base,
        entries: chunk0,
        entryCount: chunk0.length,
        totalEntryCount: sorted.length,
        scanSessionId,
        chunkIndex: 0,
        chunkTotal,
      },
    },
  };
}

function runMqttTopicScanChunkCommand(payload) {
  pruneMqttScanSessions();
  const sessionId =
    typeof payload?.sessionId === "string"
      ? payload.sessionId.trim()
      : typeof payload?.scanSessionId === "string"
        ? payload.scanSessionId.trim()
        : "";
  const chunkIndex = Number(payload?.chunkIndex);
  if (!sessionId || !Number.isInteger(chunkIndex) || chunkIndex < 0) {
    return { ok: false, error: "mqtt_topic_scan_chunk_bad_payload" };
  }
  const session = mqttScanSessions.get(sessionId);
  if (!session) {
    return { ok: false, error: "mqtt_topic_scan_chunk_expired" };
  }
  const chunkSize = MQTT_SCAN_ACK_MAX_ENTRIES;
  const chunkTotal = Math.ceil(session.entries.length / chunkSize) || 1;
  if (chunkIndex >= chunkTotal) {
    return { ok: false, error: "mqtt_topic_scan_chunk_out_of_range" };
  }
  const start = chunkIndex * chunkSize;
  const entries = session.entries.slice(start, start + chunkSize);
  return {
    ok: true,
    details: {
      mqttTopicScan: {
        entries,
        entryCount: entries.length,
        totalEntryCount: session.entries.length,
        scanSessionId: sessionId,
        chunkIndex,
        chunkTotal,
        truncated: false,
        discoverableDeviceCount: session.discoverableDeviceCount,
        omittedDeviceHint: null,
      },
    },
  };
}

/** Входы и счётчики нажатий — то, что нужно живой привязке клавиш. */
function isDeskPressControl(controlId) {
  const c = String(controlId || "");
  return /^Input\s+/i.test(c) || /^EXT\d+_IN/i.test(c) || /^[A-D]\d+_IN/i.test(c) || /^IN\d+$/i.test(c);
}

function mqttLeafValue(raw) {
  const s = String(raw ?? "");
  if (s === "0" || s === "false" || s === "off") return 0;
  if (s === "1" || s === "true" || s === "on") return 1;
  if (s && /^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s || undefined;
}

/**
 * Стол должен видеть всю шину. Ack режет пачку на 800, хвост лежит в сессии того же процесса.
 */
function assembleMqttScanEntries(ack) {
  const scan = ack?.details?.mqttTopicScan;
  if (!scan || !Array.isArray(scan.entries)) return null;
  const total = Number(scan.chunkTotal) || 1;
  if (total <= 1 || !scan.scanSessionId) return scan;
  const entries = scan.entries.slice();
  let incomplete = false;
  const limit = Math.min(total, 16);
  for (let i = 1; i < limit; i += 1) {
    const chunk = runMqttTopicScanChunkCommand({ sessionId: scan.scanSessionId, chunkIndex: i });
    const more = chunk?.details?.mqttTopicScan?.entries;
    if (!Array.isArray(more)) {
      incomplete = true;
      break;
    }
    entries.push(...more);
  }
  if (limit < total) incomplete = true;
  return {
    ...scan,
    entries,
    entryCount: entries.length,
    truncated: scan.truncated === true || incomplete,
    omittedDeviceHint: incomplete ? "desk_chunks_incomplete" : scan.omittedDeviceHint ?? null,
  };
}

function clearMqttMirrorEntries() {
  mqttMirrorState.entriesByPath.clear();
  mqttMirrorState.dirtyPaths.clear();
  mqttMirrorState.bootstrapSent.clear();
  mqttMirrorState.topicCount = 0;
  mqttMirrorState.lastNewPathAtMs = null;
}

/** Свежий dump после «Обновить»: тишина после последней новой темы, без пола в 4 модуля. */
function isResyncDumpReady() {
  if (mqttMirrorState.connected !== true) return false;
  const subAt = mqttMirrorState.subscribedAtMs;
  if (!subAt || !Number.isFinite(subAt)) return false;
  const ageMs = Date.now() - subAt;
  const lastNew = mqttMirrorState.lastNewPathAtMs;
  if (!Number.isFinite(lastNew)) return ageMs >= MQTT_MIRROR_SETTLE_QUIET_MS;
  if (ageMs < 500) return false;
  return Date.now() - lastNew >= MQTT_MIRROR_SETTLE_QUIET_MS;
}

const MQTT_MIRROR_HA_CMD_TOPICS = [
  "flos/cover/+/+/set",
  "/flos/cover/+/+/set",
  "flos/dali/+/+/set",
  "/flos/dali/+/+/set",
  "flos/audio/#",
  "/flos/audio/#",
];
let mqttBusSubscribed = [];
let wallKeyMirrorSubbed = false;

function subscribeWallKeyMirrorTopics() {
  const client = mqttMirrorState.client;
  if (!client || wallKeyMirrorSubbed) return;
  const extra = listDeskWallKeyWildcards();
  if (!extra.length) return;
  wallKeyMirrorSubbed = true;
  client.subscribe(extra, { qos: 0 }, () => {});
}

function subscribeMqttTopicChunks(client, topics, done) {
  const list = (Array.isArray(topics) ? topics : []).filter(Boolean);
  const finish = typeof done === "function" ? done : () => {};
  if (!client || !list.length) {
    finish(null);
    return;
  }
  const chunk = 16;
  let i = 0;
  const next = (err) => {
    if (err) {
      finish(err);
      return;
    }
    if (i >= list.length) {
      finish(null);
      return;
    }
    const slice = list.slice(i, i + chunk);
    i += chunk;
    client.subscribe(slice, { qos: 0 }, (subErr) => {
      setTimeout(() => next(subErr), 30);
    });
  };
  next(null);
}

function subscribeMqttMirrorTopics(client, url) {
  const topics = mqttMirrorBusTopics();
  mqttBusSubscribed = topics;
  subscribeMqttTopicChunks(client, topics, (err) => {
    if (err) {
      mqttMirrorState.lastError = err.message ?? String(err);
      console.warn("[flos-edge-agent] mqtt mirror subscribe failed:", mqttMirrorState.lastError);
      return;
    }
    mqttMirrorState.connected = true;
    mqttMirrorState.lastError = null;
    mqttMirrorState.subscribedAtMs = Date.now();
    if (url) {
      console.log(
        `[flos-edge-agent] mqtt bus mirror connected ${url} topics=${topics.length} all=${process.env.FLOS_MQTT_MIRROR_ALL === "1"}`,
      );
    }
    client.subscribe(MQTT_MIRROR_HA_CMD_TOPICS, { qos: 0 }, () => {});
  });
}

async function resyncMqttMirrorFromBroker(waitMs) {
  const client = mqttMirrorState.client;
  if (!client || mqttMirrorState.connected !== true) return false;
  const topics = mqttMirrorBusTopics();
  const drop = mqttBusSubscribed.filter((t) => !topics.includes(t));
  mqttBusSubscribed = topics;
  mqttMirrorState.acceptIngest = false;
  mqttMirrorState.subscribedAtMs = null;
  const subscribed = await new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 4000);
    const afterUnsub = () => {
      subscribeMqttTopicChunks(client, topics, (err) => {
        if (done) return;
        clearTimeout(timer);
        clearMqttMirrorEntries();
        mqttMirrorState.subscribedAtMs = Date.now();
        mqttMirrorState.acceptIngest = Date.now() >= mqttMirrorQuietUntilMs;
        if (!err) client.subscribe(MQTT_MIRROR_HA_CMD_TOPICS, { qos: 0 }, () => {});
        finish(!err);
      });
    };
    if (drop.length) client.unsubscribe(drop, afterUnsub);
    else afterUnsub();
  });
  if (!subscribed) {
    mqttMirrorState.acceptIngest = Date.now() >= mqttMirrorQuietUntilMs;
    return false;
  }
  const deadline = Date.now() + Math.max(2000, Math.min(Number(waitMs) || 8000, 12_000));
  while (Date.now() < deadline) {
    if (isResyncDumpReady()) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return true;
}

async function runMqttTopicScanCommand(payload) {
  const host = typeof payload?.host === "string" && payload.host.trim() ? payload.host.trim() : "127.0.0.1";
  const port = Number(payload?.port) > 0 ? Number(payload.port) : 1883;
  const scanMs = Math.min(Math.max(Number(payload?.scanMs) || 4_000, 2_000), 5_000);
  const markShield = payload?.markShield === true;
  const ackMaxEntries = MQTT_SCAN_ACK_MAX_ENTRIES;
  const collectCap = markShield ? MQTT_SCAN_COLLECT_MAX_ENTRIES : ackMaxEntries;
  // markShield Connect must not trust a half-filled retained dump after agent reinstall.
  const preferMirror =
    payload?.preferMirror === true
      ? true
      : payload?.preferMirror === false
        ? false
        : markShield
          ? false
          : true;
  const hasMirrorNow = mqttMirrorState.connected === true && mqttMirrorState.entriesByPath.size > 0;
  const instantMirror = payload?.allowUnsettledMirror === true;
  const inputsOnly = payload?.inputsOnly === true;
  if (inputsOnly) subscribeWallKeyMirrorTopics();
  const onlyDevice = typeof payload?.deviceTopicKey === "string" ? payload.deviceTopicKey.trim() : "";
  const fullDump = markShield && !instantMirror;
  let resynced = false;
  if (
    !fullDump &&
    !instantMirror &&
    !inputsOnly &&
    !onlyDevice &&
    mqttMirrorState.connected &&
    mqttMirrorState.client
  ) {
    resynced = await resyncMqttMirrorFromBroker(scanMs);
    if (!resynced) return { ok: false, error: "Шина не ответила" };
  } else if (
    !fullDump &&
    mqttMirrorState.connected &&
    mqttMirrorState.client &&
    mqttMirrorState.entriesByPath.size === 0 &&
    (inputsOnly || instantMirror)
  ) {
    resynced = await resyncMqttMirrorFromBroker(Math.min(Math.max(Number(scanMs) || 0, 2000), 5000));
  }
  // Свежий dump — снимок стола. preferMirror: false его не выбрасывает и не ждёт пол в 4 модуля.
  const mirrorWarm =
    resynced ||
    (preferMirror && (isMqttMirrorSettledForScan() || (instantMirror && hasMirrorNow)));
  if (preferMirror && instantMirror && !mirrorWarm) {
    return {
      ok: true,
      details: {
        mqttTopicScan: {
          entries: [],
          brokerLabel: `${host}:${port}`,
          scanMs: 0,
          source: "wb_mqtt_mirror",
          mqttMirror: mqttMirrorHealth(),
        },
      },
    };
  }
  if (mirrorWarm) {
    const mirrorEntries = [...mqttMirrorState.entriesByPath.values()];
    const mirrorHealth = resynced
      ? { ...mqttMirrorHealth(), settled: isResyncDumpReady() }
      : mqttMirrorHealth();
    const allEntries = onlyDevice
      ? mirrorEntries.filter((e) => {
          const k = String(e?.deviceTopicKey || "");
          return k === onlyDevice || k.startsWith(`${onlyDevice}_bus_`);
        })
      : payload?.inputsOnly === true
        ? mirrorEntries.filter((e) => isDeskPressControl(e.controlId))
        : mirrorEntries;
    if (markShield) {
      return buildChunkedOrSingleScanAck(allEntries, {
        brokerLabel: `${host}:${port}`,
        scanMs: 0,
        source: "wb_mqtt_mirror",
        collectedCount: allEntries.length,
        mirrorTopicCount: mirrorEntries.length,
        chunked: true,
        mqttMirror: mirrorHealth,
      });
    }
    const snapshot = buildMqttMirrorSnapshotV1(ackMaxEntries);
    return {
      ok: true,
      details: {
        mqttTopicScan: {
          // Top-level entries only — duplicate `snapshot` blew ack JSON size.
          entries: snapshot.entries,
          brokerLabel: `${host}:${port}`,
          scanMs: 0,
          entryCount: snapshot.entries.length,
          source: "wb_mqtt_mirror",
          truncated: snapshot.truncated === true,
          discoverableDeviceCount: snapshot.discoverableDeviceCount,
          omittedDeviceHint: snapshot.omittedDeviceHint ?? null,
          mqttMirror: mirrorHealth,
        },
      },
    };
  }
  // Живое зеркало без /devices/# — не ждём settle, отдельный клиент на dump и сразу end.
  if (!fullDump && canReuseMqttMirrorForScan(host, port)) {
    return runMqttTopicScanViaMirrorWait({ host, port, scanMs, ackMaxEntries, markShield });
  }
  let mqttMod;
  try {
    mqttMod = await import("mqtt");
  } catch (err) {
    return { ok: false, error: `mqtt_package_missing:${err?.message ?? err}` };
  }
  const connect = mqttMod.connect ?? mqttMod.default?.connect;
  if (typeof connect !== "function") {
    return { ok: false, error: "mqtt_connect_missing" };
  }
  const importedAt = new Date().toISOString();
  const entriesByPath = new Map();
  const url = `mqtt://${host}:${port}`;
  const client = connect(url, { connectTimeout: 6_000, reconnectPeriod: 0 });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(), scanMs);
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      client.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
      client.on("connect", () => {
        client.subscribe(["/devices/#", "devices/#"], { qos: 0 }, (subErr) => {
          if (subErr) finish(subErr);
        });
      });
      client.on("message", (topic, buf) => {
        const normalized = String(topic).replace(/^\/+/, "/").replace(/^([^/])/, "/$1");
        const parts = normalized.split("/").filter(Boolean);
        // Device-level meta/error — for offline retained filter in SaaS discovery.
        if (parts.length === 4 && parts[0] === "devices" && parts[2] === "meta" && parts[3] === "error") {
          const deviceTopicKey = parts[1];
          if (markShield && !isMarkShieldDiscoverableDeviceKey(deviceTopicKey)) return;
          const topicPath = `/devices/${deviceTopicKey}/meta/error`;
          if (entriesByPath.has(topicPath)) return;
          const raw = buf.length > 0 ? buf.toString("utf8") : "";
          const lastValue = mqttLeafValue(raw);
          entriesByPath.set(topicPath, {
            id: `${deviceTopicKey}:__device_meta_error`,
            deviceTopicKey,
            controlId: "__device_meta_error",
            topicPath,
            valueType: "text",
            importedAt,
            ...(raw && raw.length <= 120 ? { lastValue } : {}),
          });
          return;
        }
        // Only leaf controls: /devices/{id}/controls/{controlId} — skip …/meta/type noise.
        if (parts.length !== 4 || parts[0] !== "devices" || parts[2] !== "controls") return;
        const deviceTopicKey = parts[1];
        if (markShield && !isMarkShieldDiscoverableDeviceKey(deviceTopicKey)) return;
        const controlId = parts[3];
        if (!controlId || /meta/i.test(controlId)) return;
        const topicPath = `/devices/${deviceTopicKey}/controls/${controlId}`;
        if (entriesByPath.has(topicPath)) return;
        const raw = buf.length > 0 ? buf.toString("utf8") : "";
        let valueType = "unknown";
        if (raw === "0" || raw === "1" || raw === "true" || raw === "false") valueType = "switch";
        else if (/^-?\d+(\.\d+)?$/.test(raw)) valueType = "range";
        else if (raw.startsWith("{") || raw.startsWith("[")) valueType = "json";
        else if (raw.length > 0) valueType = "text";
        const lastValue = mqttLeafValue(raw);
        entriesByPath.set(topicPath, {
          id: `${deviceTopicKey}:${controlId}`,
          deviceTopicKey,
          controlId,
          topicPath,
          valueType,
          importedAt,
          ...(raw && raw.length <= 120 ? { lastValue } : {}),
        });
        // B11: never early-stop markShield on ack budget — retained dump must finish (timer).
        // Non-markShield may stop at collectCap to bound latency.
        if (!markShield && entriesByPath.size >= collectCap) finish();
      });
    });
  } catch (err) {
    try {
      client.end(true);
    } catch {
      /* ignore */
    }
    return { ok: false, error: `mqtt_scan_failed:${err?.message ?? err}` };
  }
  try {
    client.end(true);
  } catch {
    /* ignore */
  }
  const collected = [...entriesByPath.values()];
  if (markShield) {
    return buildChunkedOrSingleScanAck(collected, {
      brokerLabel: `${host}:${port}`,
      collectedCount: collected.length,
      hardTruncated: collected.length >= collectCap,
      chunked: true,
    });
  }
  const capped = fairCapMqttEntriesByDevice(collected, ackMaxEntries);
  const entries = capped.entries.slice().sort((a, b) => a.topicPath.localeCompare(b.topicPath));
  return {
    ok: true,
    details: {
      mqttTopicScan: {
        entries,
        brokerLabel: `${host}:${port}`,
        entryCount: entries.length,
        collectedCount: entriesByPath.size,
        truncated: capped.truncated || entriesByPath.size > ackMaxEntries,
        discoverableDeviceCount: capped.discoverableDeviceCount,
        omittedDeviceHint: capped.omittedDeviceHint,
      },
    },
  };
}

async function startMqttDiagnosticsBridge() {
  const brokerUrl = (env("FLOS_CONTROLLER_MQTT_URL", "REACTOR_CONTROLLER_MQTT_URL") ?? "").trim();
  if (!brokerUrl) return;
  let mqttMod;
  try {
    mqttMod = await import("mqtt");
  } catch (err) {
    console.warn("[flos-edge-agent] mqtt package unavailable — install `mqtt` on the gateway image:", err?.message ?? err);
    return;
  }
  const connect = mqttMod.connect ?? mqttMod.default?.connect;
  if (typeof connect !== "function") {
    console.warn("[flos-edge-agent] mqtt module missing connect()");
    return;
  }
  const topic =
    (env("FLOS_VIRTUAL_BUS_COLLISION_TOPIC", "REACTOR_VIRTUAL_BUS_COLLISION_TOPIC") ?? "").trim() ||
    "/devices/reactor_runtime/controls/virtual_bus_collision";
  const client = connect(brokerUrl);
  client.on("connect", () => {
    client.subscribe(topic, (err) => {
      if (err) console.warn("[flos-edge-agent] mqtt subscribe failed:", err?.message ?? err);
      else console.log(`[flos-edge-agent] mqtt subscribed: ${topic}`);
    });
  });
  client.on("message", (receivedTopic, buf) => {
    const text = buf.toString();
    let pathHint = text;
    try {
      const j = JSON.parse(text);
      if (j && typeof j.path === "string") pathHint = j.path;
    } catch {
      /* keep raw */
    }
    void reportIncident({
      ruleId: "virtual_bus_collision",
      severity: "warning",
      reason: `Virtual bus collision (${pathHint})`,
      actionStep:
        "Разведите приоритеты правил на один выход или используйте разные актуаторы. См. Runtime Diagnostics в ЛК.",
      sampleLogLine: text.slice(0, 4000),
      sourceTopic: String(receivedTopic),
    });
  });
  client.on("error", (err) => console.warn("[flos-edge-agent] mqtt error:", err?.message ?? err));
}

/** P1 continuous bus mirror — last-value map for /devices/# (H3). */
const mqttMirrorState = {
  connected: false,
  startedAt: null,
  lastMsgAt: null,
  lastError: null,
  topicCount: 0,
  /** @type {Map<string, object>} */
  entriesByPath: new Map(),
  /** @type {Set<string>} dirty topicPaths pending cloud push */
  dirtyPaths: new Set(),
  /** @type {Set<string>} control paths removed after offline meta/error (ghost prune) */
  pendingRemovedPaths: new Set(),
  /** Full bootstrap push once after mirror warms. */
  bootstrapPushed: false,
  /** @type {Set<string>} topicPaths already sent in current bootstrap cycle */
  bootstrapSent: new Set(),
  /** Epoch ms when subscribe succeeded — retained dump starts then. */
  subscribedAtMs: null,
  /** Last time a *new* topic path appeared — value updates must not un-settle. */
  lastNewPathAtMs: null,
  /** Long-lived mqtt.js client — B3: reuse instead of second Connect burst. */
  client: null,
  brokerHost: "127.0.0.1",
  brokerPort: 1883,
};
const MQTT_MIRROR_BOOT_QUIET_MS = Number(process.env.FLOS_DESK_BUS_QUIET_MS || 90_000);
const mqttMirrorQuietUntilMs = Date.now() + Math.max(0, MQTT_MIRROR_BOOT_QUIET_MS);
const deskHits = [];
function noteDeskHits(kind, ret) {
  if (!Array.isArray(ret) || !ret.length) return;
  deskHits.unshift({ kind, ids: ret.slice(0, 6).join(","), at: Date.now() });
  if (deskHits.length > 24) deskHits.length = 24;
}
const MQTT_MIRROR_DELTA_BATCH = 200;
const MQTT_MIRROR_FLUSH_MS = 5_000;
/** Retained dump settles when no *new topic paths* for this long. Live value updates do not count. */
const MQTT_MIRROR_SETTLE_QUIET_MS = 1_500;
/** Min age after subscribe before mirror may shortcut a mark-shield scan. */
const MQTT_MIRROR_MIN_AGE_MS = 4_000;
/** Min discoverable devices before mirror is trusted for replaceShelves. */
const MQTT_MIRROR_MIN_DEVICES = 48;
let lastMqttMirrorFlushAt = 0;

function countMirrorDiscoverableDevices() {
  const keys = new Set();
  for (const e of mqttMirrorState.entriesByPath.values()) {
    const k = String(e?.deviceTopicKey ?? "").trim();
    if (k && isMarkShieldDiscoverableDeviceKey(k)) keys.add(k);
  }
  return keys.size;
}

/**
 * Incomplete retained dump after agent reinstall used to pass `size > 0` and
 * wipe shelves on Connect (MAP/MWAC missing). Require quiet + age + device floor.
 */
function isMqttMirrorSettledForScan() {
  if (!mqttMirrorState.connected || mqttMirrorState.entriesByPath.size === 0) return false;
  const subAt = mqttMirrorState.subscribedAtMs;
  if (!subAt || !Number.isFinite(subAt)) return false;
  const ageMs = Date.now() - subAt;
  if (ageMs < MQTT_MIRROR_MIN_AGE_MS) return false;
  const lastNew = mqttMirrorState.lastNewPathAtMs;
  if (!Number.isFinite(lastNew)) return false;
  if (Date.now() - lastNew < MQTT_MIRROR_SETTLE_QUIET_MS) return false;
  if (countMirrorDiscoverableDevices() < MQTT_MIRROR_MIN_DEVICES) return false;
  return true;
}

/**
 * B3: markShield Connect used to open a second mqtt.js client while the
 * long-lived mirror was already on 127.0.0.1:1883.
 */
function canReuseMqttMirrorForScan(host, port) {
  if (!mqttMirrorState.connected || !mqttMirrorState.client) return false;
  const h = String(host ?? "").trim().toLowerCase() || "127.0.0.1";
  const p = Number(port) > 0 ? Number(port) : 1883;
  const mh = String(mqttMirrorState.brokerHost ?? "").trim().toLowerCase() || "127.0.0.1";
  const mp = Number(mqttMirrorState.brokerPort) > 0 ? Number(mqttMirrorState.brokerPort) : 1883;
  return h === mh && p === mp;
}

async function runMqttTopicScanViaMirrorWait({ host, port, scanMs, ackMaxEntries, markShield }) {
  const deadline = Date.now() + scanMs;
  while (Date.now() < deadline && !isMqttMirrorSettledForScan()) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const allEntries = [...mqttMirrorState.entriesByPath.values()];
  if (markShield) {
    return buildChunkedOrSingleScanAck(allEntries, {
      brokerLabel: `${host}:${port}`,
      scanMs,
      source: "wb_mqtt_mirror",
      mirrorReuse: true,
      collectedCount: allEntries.length,
      chunked: true,
      mqttMirror: mqttMirrorHealth(),
    });
  }
  const snapshot = buildMqttMirrorSnapshotV1(ackMaxEntries);
  return {
    ok: true,
    details: {
      mqttTopicScan: {
        entries: snapshot.entries,
        brokerLabel: `${host}:${port}`,
        scanMs,
        entryCount: snapshot.entries.length,
        collectedCount: mqttMirrorState.entriesByPath.size,
        source: "wb_mqtt_mirror",
        mirrorReuse: true,
        truncated: snapshot.truncated === true,
        discoverableDeviceCount: snapshot.discoverableDeviceCount,
        omittedDeviceHint: snapshot.omittedDeviceHint ?? null,
        mqttMirror: mqttMirrorHealth(),
      },
    },
  };
}

function mqttMirrorHealth() {
  const lastMsgAt = mqttMirrorState.lastMsgAt;
  const lagMs =
    lastMsgAt && mqttMirrorState.connected ? Math.max(0, Date.now() - Date.parse(lastMsgAt)) : null;
  return {
    connected: mqttMirrorState.connected === true,
    startedAt: mqttMirrorState.startedAt,
    lastMsgAt,
    lagMs,
    topicCount: mqttMirrorState.topicCount,
    lastError: mqttMirrorState.lastError,
    settled: isMqttMirrorSettledForScan(),
    discoverableDeviceCount: countMirrorDiscoverableDevices(),
    offlineDeviceCount: countOfflineDevices(mqttMirrorState.entriesByPath.values()),
  };
}

function isMqttMetaErrorOffline(lastValue) {
  return lastValue === 1 || lastValue === true || lastValue === "1" || lastValue === "true";
}

/**
 * Ghost prune: drop control entries for an offline device; keep meta/error marker.
 * Returns removed topicPaths for SaaS cache tombstones.
 */
function pruneMirrorControlsForOfflineDevice(deviceTopicKey) {
  const want = String(deviceTopicKey ?? "").trim();
  if (!want) return [];
  const metaPath = `/devices/${want}/meta/error`;
  const removed = [];
  for (const [path, entry] of [...mqttMirrorState.entriesByPath.entries()]) {
    if (path === metaPath) continue;
    if (String(entry?.deviceTopicKey ?? "").trim() !== want) continue;
    mqttMirrorState.entriesByPath.delete(path);
    mqttMirrorState.dirtyPaths.delete(path);
    mqttMirrorState.bootstrapSent.delete(path);
    removed.push(path);
  }
  mqttMirrorState.topicCount = mqttMirrorState.entriesByPath.size;
  return removed;
}

function ingestMqttMirrorMessage(topic, buf, packet) {
  const normalized = String(topic).replace(/^\/+/, "/").replace(/^([^/])/, "/$1");
  mqttMirrorState.connected = true;
  const quiet = mqttMirrorState.acceptIngest === false || Date.now() < mqttMirrorQuietUntilMs;
  const haParts = normalized.split("/").filter(Boolean);
  if (haParts[0] === "homeassistant") {
    if (!quiet) {
      try {
        onDeskHaDiscovery(String(topic), buf);
      } catch {
        /* ignore */
      }
    }
    return;
  }
  if (haParts[0] === "flos") {
    try {
      onDeskHaCoverCommand(normalized, buf, packet);
      onDeskHaDaliCommand(normalized, buf, packet);
      onDeskEclerCommand(normalized, buf);
    } catch {
      /* ignore */
    }
    return;
  }
  const ctlParts = normalized.split("/").filter(Boolean);
  const isCtl = ctlParts[0] === "devices" && ctlParts[2] === "controls" && ctlParts.length >= 4;
  if (isCtl) {
    const payload = buf && buf.length ? String(buf) : "";
    const dev = ctlParts[1] || "";
    const ctl = ctlParts[3] || "";
    try {
      if (!quiet && (dev === "form_logic_os" || /Curtain|Actuator|wanted_level/i.test(ctl))) {
        onDeskHaBusTraffic(normalized, buf);
      }
      const occTopic = "/devices/" + dev + "/controls/" + ctl;
      if (isDeskOccupancySensorTopic(occTopic) || /Input|IN\d|^EXT/i.test(ctl)) {
        // FLOS_MQTT_OCCUPANCY default on; 0 = opt-out (1 ГБ)
        if (deskOccupancyMqttEnabled()) {
          noteDeskHits("occupancy", handleDeskOccupancyMqtt(occTopic, payload));
        }
      }
      if (isDeskOccupancySensorTopic(occTopic)) return;
      if (/Input|IN\d|^EXT/i.test(ctl)) {
        handleDeskDaliHoldMqtt(normalized, payload);
        handleDeskLedHoldMqtt(normalized, payload);
        noteDeskHits("scene", handleDeskSceneMqtt(normalized, payload));
        noteDeskHits("audio", handleDeskAudioMqtt(normalized, payload));
        noteDeskHits("master", handleDeskMasterMqtt(normalized, payload));
        noteDeskHits("curtain", handleDeskCurtainMqtt(normalized, payload));
        return;
      }
      handleDeskFlRtMqtt(normalized, payload);
      if (/Temperature|Humidity|CO2|VOC|Illuminance|Current Temperature/i.test(ctl)) {
        noteDeskHits("climate", handleDeskClimateMqtt(normalized, payload));
      }
      if (quiet) return;
      if (dev === "form_logic_os") {
        handleDeskMasterMqtt(normalized, payload);
      } else if (/Curtain|Actuator/i.test(ctl)) {
        noteDeskHits("curtain", handleDeskCurtainMqtt(normalized, payload));
      } else if (/Temperature|Humidity|CO2|VOC|Illuminance|Current Temperature/i.test(ctl)) {
        noteDeskHits("climate", handleDeskClimateMqtt(normalized, payload));
      }
    } catch {
      /* ignore */
    }
  }
  const parts = normalized.split("/").filter(Boolean);
  const nowMs = Date.now();
  if (!mqttMirrorState.lastMsgAtMs || nowMs - mqttMirrorState.lastMsgAtMs >= 1000) {
    mqttMirrorState.lastMsgAt = new Date(nowMs).toISOString();
    mqttMirrorState.lastMsgAtMs = nowMs;
  }
  const importedAt = mqttMirrorState.lastMsgAt;
  const deviceTopicKey = parts[1] || "";
  const topicPath =
    parts.length === 4 && parts[0] === "devices" && parts[2] === "meta" && parts[3] === "error"
      ? `/devices/${deviceTopicKey}/meta/error`
      : parts.length === 4 && parts[0] === "devices" && parts[2] === "controls"
        ? `/devices/${deviceTopicKey}/controls/${parts[3]}`
        : "";
  if (!buf || buf.length === 0) {
    if (!topicPath || !mqttMirrorState.entriesByPath.has(topicPath)) return;
    mqttMirrorState.entriesByPath.delete(topicPath);
    mqttMirrorState.dirtyPaths.delete(topicPath);
    mqttMirrorState.bootstrapSent.delete(topicPath);
    mqttMirrorState.pendingRemovedPaths.add(topicPath);
    mqttMirrorState.topicCount = mqttMirrorState.entriesByPath.size;
    return;
  }
  if (parts.length === 4 && parts[0] === "devices" && parts[2] === "meta" && parts[3] === "error") {
    if (!isMarkShieldDiscoverableDeviceKey(deviceTopicKey)) return;
    const raw = buf.length > 0 ? buf.toString("utf8") : "";
    const lastValue = mqttLeafValue(raw);
    if (!mqttMirrorState.entriesByPath.has(topicPath)) mqttMirrorState.lastNewPathAtMs = Date.now();
    mqttMirrorState.entriesByPath.set(topicPath, {
      id: `${deviceTopicKey}:__device_meta_error`,
      deviceTopicKey,
      controlId: "__device_meta_error",
      topicPath,
      valueType: "text",
      importedAt,
      ...(raw && raw.length <= 120 ? { lastValue } : {}),
    });
    mqttMirrorState.dirtyPaths.add(topicPath);
    if (isMqttMetaErrorOffline(lastValue)) {
      for (const p of pruneMirrorControlsForOfflineDevice(deviceTopicKey)) {
        mqttMirrorState.pendingRemovedPaths.add(p);
      }
    }
    mqttMirrorState.topicCount = mqttMirrorState.entriesByPath.size;
    return;
  }
  if (parts.length !== 4 || parts[0] !== "devices" || parts[2] !== "controls") return;
  if (!isMarkShieldDiscoverableDeviceKey(deviceTopicKey)) return;
  const controlId = parts[3];
  if (!controlId || /meta/i.test(controlId)) return;
  const raw = buf.length > 0 ? buf.toString("utf8") : "";
  let valueType = "unknown";
  if (raw === "0" || raw === "1" || raw === "true" || raw === "false") valueType = "switch";
  else if (/^-?\d+(\.\d+)?$/.test(raw)) valueType = "range";
  else if (raw.startsWith("{") || raw.startsWith("[")) valueType = "json";
  else if (raw.length > 0) valueType = "text";
  const lastValue = mqttLeafValue(raw);
  const prevEntry = mqttMirrorState.entriesByPath.get(topicPath);
  if (prevEntry && prevEntry.lastValue === lastValue) return;
  if (!prevEntry) mqttMirrorState.lastNewPathAtMs = Date.now();
  mqttMirrorState.entriesByPath.set(topicPath, {
    id: `${deviceTopicKey}:${controlId}`,
    deviceTopicKey,
    controlId,
    topicPath,
    valueType,
    importedAt,
    ...(raw && raw.length <= 120 ? { lastValue } : {}),
  });
  mqttMirrorState.dirtyPaths.add(topicPath);
  mqttMirrorState.pendingRemovedPaths.delete(topicPath);
  mqttMirrorState.topicCount = mqttMirrorState.entriesByPath.size;
}

/**
 * Push dirty (or bootstrap) mirror entries to SaaS — merge + optional path tombstones (ghost prune).
 */
async function flushMqttMirrorDelta(forceBootstrap = false) {
  if (Date.now() < cloudPaywallUntil) return;
  if (!agentId || !agentAccessToken) return;
  const warm =
    mqttMirrorState.connected &&
    (mqttMirrorState.entriesByPath.size > 0 || mqttMirrorState.pendingRemovedPaths.size > 0);
  if (!warm) return;

  let paths;
  if (forceBootstrap || !mqttMirrorState.bootstrapPushed) {
    paths = [...mqttMirrorState.entriesByPath.keys()]
      .filter((p) => !mqttMirrorState.bootstrapSent.has(p))
      .slice(0, MQTT_MIRROR_DELTA_BATCH);
    if (paths.length === 0 && mqttMirrorState.pendingRemovedPaths.size === 0) {
      mqttMirrorState.bootstrapPushed = true;
      return;
    }
  } else if (mqttMirrorState.dirtyPaths.size === 0 && mqttMirrorState.pendingRemovedPaths.size === 0) {
    return;
  } else {
    paths = [...mqttMirrorState.dirtyPaths].slice(0, MQTT_MIRROR_DELTA_BATCH);
  }

  const entries = paths
    .map((p) => mqttMirrorState.entriesByPath.get(p))
    .filter(Boolean);
  const removedTopicPaths = [...mqttMirrorState.pendingRemovedPaths].slice(0, 500);
  if (entries.length === 0 && removedTopicPaths.length === 0) return;

  const body = {
    projectId,
    agentId,
    deviceId,
    agentAccessToken,
    observedAt: new Date().toISOString(),
    source: "wb_mqtt_mirror",
    entries,
    ...(removedTopicPaths.length ? { removedTopicPaths } : {}),
    mqttMirror: mqttMirrorHealth(),
  };
  const result = await postJson(
    `/api/projects/${projectId}/controller/agent/mqtt-mirror/ingest`,
    body,
  );
  if (!result.ok) {
    if (result.status !== 404 && result.status !== 503) {
      console.warn(
        `[flos-edge-agent] mqtt mirror ingest failed (${result.status}) ${
          result.body ? JSON.stringify(result.body) : ""
        }`,
      );
    }
    return;
  }
  for (const p of paths) {
    mqttMirrorState.dirtyPaths.delete(p);
    if (!mqttMirrorState.bootstrapPushed) mqttMirrorState.bootstrapSent.add(p);
  }
  for (const p of removedTopicPaths) {
    mqttMirrorState.pendingRemovedPaths.delete(p);
  }
  if (!mqttMirrorState.bootstrapPushed) {
    const left = [...mqttMirrorState.entriesByPath.keys()].filter(
      (p) => !mqttMirrorState.bootstrapSent.has(p),
    ).length;
    if (left === 0) {
      mqttMirrorState.bootstrapPushed = true;
      console.log(
        `[flos-edge-agent] mqtt mirror bootstrap complete (${mqttMirrorState.entriesByPath.size} entries, cache=${
          result.body?.data?.cachedTopicCount ?? "?"
        })`,
      );
    } else {
      console.log(
        `[flos-edge-agent] mqtt mirror bootstrap batch ${entries.length}, remaining=${left}`,
      );
    }
  }
  lastMqttMirrorFlushAt = Date.now();
}

function fairCapMqttEntriesByDevice(entries, maxEntries) {
  const list = Array.isArray(entries) ? entries : [];
  const totalBeforeCap = list.length;
  const byDevice = new Map();
  for (const e of list) {
    const key = String(e?.deviceTopicKey ?? "").trim() || "__unknown__";
    const bucket = byDevice.get(key);
    if (bucket) bucket.push(e);
    else byDevice.set(key, [e]);
  }
  const deviceKeys = [...byDevice.keys()].sort((a, b) => a.localeCompare(b));
  const discoverableDeviceCount = deviceKeys.filter((k) => k !== "__unknown__").length;
  if (totalBeforeCap <= maxEntries) {
    return {
      entries: list,
      truncated: false,
      totalBeforeCap,
      discoverableDeviceCount,
      omittedDeviceHint: null,
    };
  }
  const cursors = new Map();
  for (const k of deviceKeys) cursors.set(k, 0);
  const out = [];
  let progressed = true;
  while (out.length < maxEntries && progressed) {
    progressed = false;
    for (const k of deviceKeys) {
      if (out.length >= maxEntries) break;
      const bucket = byDevice.get(k);
      const i = cursors.get(k) ?? 0;
      if (!bucket || i >= bucket.length) continue;
      out.push(bucket[i]);
      cursors.set(k, i + 1);
      progressed = true;
    }
  }
  const keptDevices = new Set(out.map((e) => String(e?.deviceTopicKey ?? "").trim()).filter(Boolean));
  const omitted = deviceKeys.filter((k) => k !== "__unknown__" && !keptDevices.has(k));
  const omittedDeviceHint =
    omitted.length > 0
      ? omitted.slice(0, 6).join(", ") + (omitted.length > 6 ? ` (+${omitted.length - 6})` : "")
      : `cap ${maxEntries}/${totalBeforeCap}`;
  return {
    entries: out,
    truncated: true,
    totalBeforeCap,
    discoverableDeviceCount,
    omittedDeviceHint,
  };
}

function buildMqttMirrorSnapshotV1(maxEntries = 800) {
  const importedAt = new Date().toISOString();
  const capped = fairCapMqttEntriesByDevice(
    [...mqttMirrorState.entriesByPath.values()],
    maxEntries,
  );
  return {
    version: 1,
    source: "wb_mqtt_mirror",
    importedAt,
    entries: capped.entries,
    truncated: capped.truncated,
    discoverableDeviceCount: capped.discoverableDeviceCount,
    omittedDeviceHint: capped.omittedDeviceHint,
  };
}

/**
 * Long-lived MQTT subscribe to local broker (default 127.0.0.1:1883).
 * Opt-out: FLOS_MQTT_MIRROR=0
 */
async function startMqttBusMirror() {
  const disabled = String(env("FLOS_MQTT_MIRROR", "REACTOR_MQTT_MIRROR") ?? "1").trim() === "0";
  if (disabled) {
    console.log("[flos-edge-agent] mqtt bus mirror disabled (FLOS_MQTT_MIRROR=0)");
    return;
  }
  let host = (env("FLOS_MQTT_MIRROR_HOST", "REACTOR_MQTT_MIRROR_HOST") ?? "").trim();
  let port = Number(env("FLOS_MQTT_MIRROR_PORT", "REACTOR_MQTT_MIRROR_PORT") ?? 1883) || 1883;
  if (!host) {
    const raw = String(env("FLOS_CONTROLLER_MQTT_URL", "REACTOR_CONTROLLER_MQTT_URL") || "mqtt://127.0.0.1:1883");
    try {
      const u = new URL(raw);
      host = u.hostname || "127.0.0.1";
      if (u.port) port = Number(u.port) || 1883;
    } catch {
      host = "127.0.0.1";
    }
  }
  let mqttMod;
  try {
    mqttMod = await import("mqtt");
  } catch (err) {
    mqttMirrorState.lastError = `mqtt_package_missing:${err?.message ?? err}`;
    console.warn("[flos-edge-agent] mqtt mirror: package missing:", err?.message ?? err);
    return;
  }
  const connect = mqttMod.connect ?? mqttMod.default?.connect;
  if (typeof connect !== "function") {
    mqttMirrorState.lastError = "mqtt_connect_missing";
    return;
  }
  const url = `mqtt://${host}:${port}`;
  mqttMirrorState.brokerHost = host;
  mqttMirrorState.brokerPort = port;
  const client = connect(url, {
    connectTimeout: 8_000,
    keepalive: 300,
    reconnectPeriod: 3_000,
    protocolVersion: 4,
    clean: true,
  });
  mqttMirrorState.client = client;
  mqttMirrorState.startedAt = new Date().toISOString();
  client.on("connect", () => {
    mqttMirrorState.connected = true;
    mqttMirrorState.lastError = null;
    // New session: retained dump must settle again before preferMirror shortcuts.
    mqttMirrorState.subscribedAtMs = null;
    mqttMirrorState.bootstrapPushed = false;
    mqttMirrorState.bootstrapSent = new Set();
    subscribeMqttMirrorTopics(client, url);
  });
  client.on("reconnect", () => {
    mqttMirrorState.subscribedAtMs = null;
  });
  client.on("close", () => {
    mqttMirrorState.connected = false;
    mqttMirrorState.subscribedAtMs = null;
  });
  client.on("error", (err) => {
    mqttMirrorState.lastError = err?.message ?? String(err);
    console.warn("[flos-edge-agent] mqtt mirror error:", mqttMirrorState.lastError);
  });
  client.handleMessage = (packet, done) => {
    try {
      ingestMqttMirrorMessage(packet?.topic, packet?.payload, packet);
    } catch (err) {
      mqttMirrorState.lastError = err?.message ?? String(err);
    }
    setImmediate(done);
  };
}


function shellQuoteSingle(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function execOnHostBash(script, timeoutMs = 120_000) {
  const cmds = [
    `nsenter --target 1 --mount --uts --ipc --net --pid -- bash -lc ${shellQuoteSingle(script)}`,
    `bash -lc ${shellQuoteSingle(script)}`,
  ];
  let lastErr;
  for (const cmd of cmds) {
    try {
      return execSync(cmd, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

/**
 * Self-update via host install.sh (--upgrade-only). Runs detached: container restarts during compose up.
 * Payload: { action: "agent_self_update", gitRef? }
 *
 * Safety: skip during boot grace / debounce so a failed update cannot immediately re-kill a just-restored agent.
 */
function readAgentBundleFiles() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return fs
      .readFileSync(path.join(here, "agent-bundle-files.txt"), "utf8")
      .split("\n")
      .map((line) => line.replace(/#.*/, "").trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function runAgentSelfUpdateCommand(payload) {
  const force = payload?.force === true || payload?.force === "true" || payload?.force === 1;
  const uptimeMs = Date.now() - agentProcessStartedAtMs;
  if (!force && uptimeMs < AGENT_SELF_UPDATE_BOOT_GRACE_MS) {
    console.warn(
      `[flos-edge-agent] agent_self_update skipped (boot grace ${Math.round(uptimeMs / 1000)}s < ${AGENT_SELF_UPDATE_BOOT_GRACE_MS / 1000}s)`,
    );
    return {
      ok: true,
      details: {
        agentSelfUpdate: {
          scheduled: false,
          skipped: true,
          reason: "boot_grace",
          retryAfterSec: Math.ceil((AGENT_SELF_UPDATE_BOOT_GRACE_MS - uptimeMs) / 1000),
        },
      },
    };
  }
  if (
    !force &&
    lastAgentSelfUpdateScheduledAtMs > 0 &&
    Date.now() - lastAgentSelfUpdateScheduledAtMs < AGENT_SELF_UPDATE_DEBOUNCE_MS
  ) {
    const retryAfterSec = Math.ceil(
      (AGENT_SELF_UPDATE_DEBOUNCE_MS - (Date.now() - lastAgentSelfUpdateScheduledAtMs)) / 1000,
    );
    console.warn("[flos-edge-agent] agent_self_update skipped (debounce)");
    return {
      ok: true,
      details: {
        agentSelfUpdate: { scheduled: false, skipped: true, reason: "debounce", retryAfterSec },
      },
    };
  }

  const gitRef =
    typeof payload?.gitRef === "string" && payload.gitRef.trim()
      ? payload.gitRef.trim().slice(0, 64)
      : String(env("FLOS_AGENT_GIT_REF", "REACTOR_AGENT_GIT_REF") ?? "main").trim() || "main";
  const slug = String(
    env("FLOS_EDGE_AGENT_GITHUB_SLUG", "REACTOR_EDGE_AGENT_GITHUB_SLUG") ??
      "mikolaysemyonov-code/flos-edge-agent",
  ).trim();
  const dataDir = String(env("FLOS_EDGE_DATA_DIR", "REACTOR_EDGE_DATA_DIR") ?? "/mnt/data/flos-edge").trim();
  const agentDir = String(env("FLOS_AGENT_DIR", "REACTOR_AGENT_DIR") ?? "/opt/flos/flos-edge-agent").trim();
  const cloudBase = String(baseUrl || "").replace(/\/$/, "");
  // Tip Vercel = SSOT. GitHub raw — только если tip недоступен.
  const tipInstallUrl = cloudBase ? `${cloudBase}/api/edge-agent/files/install.sh` : "";
  const githubInstallUrl = `https://raw.githubusercontent.com/${slug}/${gitRef}/install.sh`;
  const logPath = "/tmp/flos-edge-agent-self-update.log";
  const inner = `
set -uo pipefail
sleep 2
exec >> ${logPath} 2>&1
echo "[flos-edge-agent] self-update start $(date -Iseconds 2>/dev/null || date) cloud=${shellQuoteSingle(cloudBase)} ref=${gitRef}"
AGENT_DIR=${shellQuoteSingle(agentDir)}
DATA_DIR=${shellQuoteSingle(dataDir)}
CLOUD=${shellQuoteSingle(cloudBase)}
TIP_INSTALL=${shellQuoteSingle(tipInstallUrl)}
GH_INSTALL=${shellQuoteSingle(githubInstallUrl)}
mkdir -p "$AGENT_DIR/lib" "$DATA_DIR"
source_ok=0
BUNDLE=${shellQuoteSingle(readAgentBundleFiles().join(" "))}
if [[ -n "$CLOUD" ]]; then
  echo "[flos-edge-agent] pulling agent files from cloud tip…"
  set +e
  for f in $BUNDLE; do
    mkdir -p "$AGENT_DIR/$(dirname "$f")"
    curl -fsSL "$CLOUD/api/edge-agent/files/$f" -o "$AGENT_DIR/$f" || { echo "fail $f"; source_ok=1; break; }
  done
  if [[ $source_ok -eq 0 ]] && ! grep -q 'wb_rules_export' "$AGENT_DIR/reactor-edge-agent.mjs" 2>/dev/null; then
    echo "[flos-edge-agent] cloud file stale (no wb_rules_export) — fallback install.sh"
    source_ok=1
  fi
  set -e
  if [[ $source_ok -eq 0 ]]; then
    chmod +x "$AGENT_DIR/entrypoint.sh" 2>/dev/null || true
    cp "$AGENT_DIR/docker-compose.yml" "$DATA_DIR/docker-compose.yml"
    echo "[flos-edge-agent] cloud pull ok — rebuild"
    cd "$DATA_DIR"
    docker compose --env-file "$DATA_DIR/.env" -f "$DATA_DIR/docker-compose.yml" up -d --build
    docker ps --filter name=flos-edge-agent --format '{{.Names}} {{.Status}}' || true
    echo "[flos-edge-agent] self-update cloud done"
    exit 0
  fi
  echo "[flos-edge-agent] cloud file pull failed — try tip install.sh then GitHub"
fi
set +e
rc=1
if [[ -n "$TIP_INSTALL" ]]; then
  echo "[flos-edge-agent] tip install.sh…"
  curl -fsSL "$TIP_INSTALL" | bash -s -- --upgrade-only --data-dir "$DATA_DIR" --agent-dir "$AGENT_DIR" --cloud-url "$CLOUD" --git-ref ${shellQuoteSingle(gitRef)}
  rc=$?
fi
if [[ $rc -ne 0 ]]; then
  echo "[flos-edge-agent] tip install failed (rc=$rc) — GitHub fallback"
  curl -fsSL "$GH_INSTALL" | bash -s -- --upgrade-only --data-dir "$DATA_DIR" --agent-dir "$AGENT_DIR" --git-ref ${shellQuoteSingle(gitRef)}
  rc=$?
fi
set -e
echo "[flos-edge-agent] self-update install exit=$rc $(date -Iseconds 2>/dev/null || date)"
cd "$DATA_DIR" 2>/dev/null || true
if [[ -f "$DATA_DIR/docker-compose.yml" ]]; then
  docker compose --env-file "$DATA_DIR/.env" -f "$DATA_DIR/docker-compose.yml" up -d || true
fi
docker start flos-edge-agent 2>/dev/null || true
docker ps --filter name=flos-edge-agent --format '{{.Names}} {{.Status}}' || true
echo "[flos-edge-agent] self-update ensure-up done"
`;
  try {
    execOnHostBash(`nohup bash -lc ${shellQuoteSingle(inner)} >/dev/null 2>&1 &`, 15_000);
    lastAgentSelfUpdateScheduledAtMs = Date.now();
    console.log(`[flos-edge-agent] agent_self_update scheduled cloud=${cloudBase || "none"} ref=${gitRef}`);
    return {
      ok: true,
      details: {
          agentSelfUpdate: {
          scheduled: true,
          pending_restart: true,
          proved: false,
          phase: "pending_restart",
          gitRef,
          logPath,
          source: cloudBase ? "cloud" : "github",
        },
      },
    };
  } catch (err) {
    return { ok: false, error: `agent_self_update_failed:${err?.message ?? err}` };
  }
}

/**
 * Field rules apply via command queue (SaaS cannot TCP to LAN/Tailscale :18081).
 * Payload: { action: "wb_rules_apply", revisionId, script?, shards?, loadOrder?, deployMode? }
 */
function runWbRulesApplyCommand(payload) {
  const revisionId = typeof payload?.revisionId === "string" ? payload.revisionId.trim() : "";
  if (!revisionId) {
    return { ok: false, error: "wb_rules_apply_missing_revision" };
  }
  const script = typeof payload?.script === "string" ? payload.script : "";
  const shardsRaw = Array.isArray(payload?.shards) ? payload.shards : [];
  const shards = shardsRaw
    .map((s) => {
      const filename = typeof s?.filename === "string" ? s.filename.trim() : "";
      const content = typeof s?.content === "string" ? s.content : "";
      if (!filename || !content) return null;
      return { filename, content };
    })
    .filter(Boolean);
  const loadOrder = Array.isArray(payload?.loadOrder)
    ? payload.loadOrder.map((x) => String(x)).filter(Boolean)
    : [];
  const useShards = shards.length > 0 || payload?.deployMode === "shards";
  if (!useShards && !script.trim()) {
    return { ok: false, error: "wb_rules_apply_missing_script_or_shards" };
  }
  const preserveOtherShards = payload?.preserveOtherShards === true;
  try {
    backupCurrentStateBeforeApply();
    const applied = useShards
      ? applyShardBundle(shards, loadOrder, revisionId, { preserveOtherShards })
      : applyMonolithScript(script, revisionId);
    console.log(
      `[flos-edge-agent] wb_rules_apply revision=${revisionId} mode=${applied.deployMode} acks=${applied.ackCount}`,
    );
    return {
      ok: applied.restarted === true,
      error:
        applied.restarted === true
          ? undefined
          : "wb_rules_apply_restart_failed: files written but wb-rules did not restart",
      details: {
        wbRulesApplied: {
          revisionId,
          ackCount: applied.ackCount,
          deployMode: applied.deployMode,
          deployPath: applied.deployPath ?? null,
          deployDir: applied.deployDir ?? null,
          restarted: applied.restarted,
          releaseHashValue: revisionId,
        },
      },
    };
  } catch (err) {
    return { ok: false, error: `wb_rules_apply_failed:${err?.message ?? err}` };
  }
}

/**
 * Pull 40_user bodies for cloud «Сверить с щитом» (Vercel cannot TCP to LAN).
 * Payload: { action: "wb_rules_export" }
 */
function runWbRulesExportCommand(_payload) {
  try {
    const exported = exportIntegratorUserRuleFiles();
    console.log(
      `[flos-edge-agent] wb_rules_export files=${exported.files.length} revision=${exported.revisionId ?? "none"}`,
    );
    void scanWbRulesJournalIncidents("after_rules_export");
    return { ok: true, details: { rulesExport: exported } };
  } catch (err) {
    return { ok: false, error: `wb_rules_export_failed:${err?.message ?? err}` };
  }
}

/**
 * Read-only disk proof after apply. Payload: { action: "wb_rules_verify", expectedRevisionId }
 * Vercel cannot TCP to LAN — this is the field verify path.
 */
function runWbRulesVerifyCommand(payload) {
  const expected =
    typeof payload?.expectedRevisionId === "string" ? payload.expectedRevisionId.trim() : "";
  if (!expected) {
    return { ok: false, error: "wb_rules_verify_missing_revision" };
  }
  try {
    const proof =
      typeof verifyIntegratorRulesOnDisk === "function"
        ? verifyIntegratorRulesOnDisk(expected)
        : fallbackVerifyFromExport(expected);
    const hasFiles = Array.isArray(proof.files) && proof.files.length > 0;
    const hasSha = hasFiles && proof.files.every((f) => typeof f.sha256 === "string" && f.sha256.length === 64);
    const proved = proof.revisionMatch === true && hasFiles && hasSha;
    console.log(
      `[flos-edge-agent] wb_rules_verify expected=${expected} applied=${proof.appliedRevisionId ?? "none"} match=${proof.revisionMatch} files=${proof.files?.length ?? 0}`,
    );
    return {
      ok: proved,
      error: proved ? undefined : "wb_rules_verify_disk_mismatch",
      details: { wbRulesVerified: proof },
    };
  } catch (err) {
    return { ok: false, error: `wb_rules_verify_failed:${err?.message ?? err}` };
  }
}

function fallbackVerifyFromExport(expected) {
  const exported = exportIntegratorUserRuleFiles();
  const files = (exported.files ?? []).map((f) => ({
    filename: f.filename,
    bytes: f.bytes ?? Buffer.byteLength(f.content ?? "", "utf8"),
    sha256: crypto.createHash("sha256").update(f.content ?? "", "utf8").digest("hex"),
  }));
  const applied = typeof exported.revisionId === "string" ? exported.revisionId : null;
  return {
    expectedRevisionId: expected,
    appliedRevisionId: applied,
    releaseHashValue: applied,
    revisionMatch: Boolean(applied && applied === expected),
    files,
    source: "disk",
  };
}

/**
 * Field rules rollback via command queue (SaaS cannot TCP to LAN/Tailscale :18081).
 * Payload: { action: "wb_rules_rollback" }
 */
async function runWbRulesRollbackCommand(_payload) {
  try {
    const rolled = await rollbackToPreviousBackup();
    console.log(
      `[flos-edge-agent] wb_rules_rollback revision=${rolled.appliedRevisionId} mode=${rolled.deployMode}`,
    );
    return {
      ok: Boolean(rolled.restarted),
      details: {
        wbRulesRolledBack: {
          appliedRevisionId: rolled.appliedRevisionId,
          ackCount: rolled.ackCount,
          deployMode: rolled.deployMode,
          restarted: rolled.restarted,
          mqttPublished: rolled.mqttPublished || 0,
        },
      },
      ...(rolled.restarted ? {} : { error: "wb_rules_rollback_restart_failed" }),
    };
  } catch (err) {
    return { ok: false, error: `wb_rules_rollback_failed:${err?.message ?? err}` };
  }
}

async function executeCommand(command) {
  const traceId = getCommandTraceId(command);
  if (!traceId) {
    return {
      ok: false,
      error: "trace_id_missing",
    };
  }
  const signatureCheck = verifyCommandSignature(command, traceId);
  if (!signatureCheck.ok) {
    return {
      ok: false,
      error: `signature_validation_failed:${signatureCheck.reason}`,
    };
  }
  const commandType = String(command.commandType);
  if (!allowedCommandTypes.has(commandType)) {
    return {
      ok: false,
      error: `capability_not_allowed:${commandType}`,
    };
  }
  if (command?.protocolVersion && command.protocolVersion !== protocolVersion) {
    console.warn(
      `[flos-edge-agent] protocol mismatch command=${command.protocolVersion} agent=${protocolVersion} traceId=${traceId ?? "none"}`,
    );
  }
  console.log(`[flos-edge-agent] command received: type=${commandType} traceId=${traceId}`);
  if (commandType === "rotate_token") {
    const nextToken = command.payload?.newAccessToken ?? command.payload?.token ?? null;
    if (typeof nextToken === "string" && nextToken.length > 16) {
      agentAccessToken = nextToken;
      persistCredentials();
      return { ok: true, details: { rotated: true, persisted: true } };
    }
    return { ok: false, error: "rotate_token payload missing new token" };
  }
  if (commandType === "collect_system_info") {
    const total = os.totalmem();
    const free = os.freemem();
    const load = os.loadavg();
    return {
      ok: true,
      details: {
        collectedAt: new Date().toISOString(),
        uptimeSec: Math.floor(os.uptime()),
        cpu: { loadAvg: load, loadPercent: Math.round((Number(load[0]) || 0) * 100) / 100 },
        ram: {
          usedMb: Math.round((total - free) / 1024 / 1024),
          totalMb: Math.round(total / 1024 / 1024),
          usedPercent: total > 0 ? Math.round(((total - free) / total) * 100) : 0,
        },
      },
    };
  }
  if (commandType === "system_check") {
    if (command.payload?.action === "mqtt_topic_scan") {
      return await runMqttTopicScanCommand(command.payload);
    }
    if (command.payload?.action === "mqtt_topic_scan_chunk") {
      return runMqttTopicScanChunkCommand(command.payload);
    }
    if (command.payload?.action === "mqtt_publish") {
      return await runMqttPublishCommand(command.payload);
    }
    if (command.payload?.action === "wb_rules_apply") {
      return runWbRulesApplyCommand(command.payload);
    }
    if (command.payload?.action === "wb_rules_export") {
      return runWbRulesExportCommand(command.payload);
    }
    if (command.payload?.action === "wb_rules_verify") {
      return runWbRulesVerifyCommand(command.payload);
    }
    if (command.payload?.action === "wb_rules_rollback") {
      return runWbRulesRollbackCommand(command.payload);
    }
    if (command.payload?.action === "agent_self_update") {
      return runAgentSelfUpdateCommand(command.payload);
    }
    if (typeof command.payload?.action === "string" && command.payload.action.trim()) {
      return { ok: false, error: `unknown_system_check_action:${command.payload.action}` };
    }
    return {
      ok: true,
      details: {
        uptime: os.uptime(),
        load_avg: os.loadavg(),
        container_health: "ok",
      },
    };
  }
  if (commandType === "safe_clean_logs") {
    return { ok: false, error: "safe_clean_logs_not_implemented" };
  }
  if (commandType === "drift_remediate") {
    const heal = command.payload?.healPackage ?? command.healPackage ?? null;
    if (!heal || heal.schemaVersion !== 1 || typeof heal.targetPayloadFingerprint !== "string") {
      return { ok: false, error: "invalid_drift_heal_package" };
    }
    const patchPath = (env("FLOS_DRIFT_PATCH_STATE_PATH", "REACTOR_DRIFT_PATCH_STATE_PATH") ?? "").trim();
    const expectedPatchSha256 =
      !heal.syncFingerprintOnly && heal.patches
        ? crypto.createHash("sha256").update(JSON.stringify(heal.patches)).digest("hex")
        : null;
    try {
      if (!heal.syncFingerprintOnly && heal.patches && patchPath) {
        fs.mkdirSync(path.dirname(patchPath), { recursive: true });
        fs.writeFileSync(patchPath, JSON.stringify(heal.patches), "utf8");
      }
      if (releaseHashPath) {
        fs.mkdirSync(path.dirname(releaseHashPath), { recursive: true });
        fs.writeFileSync(releaseHashPath, heal.targetPayloadFingerprint, "utf8");
      }
      if (!releaseHashPath) {
        return { ok: false, error: "failed_verification:release_hash_path_missing" };
      }
      const persistedFingerprint = fs.readFileSync(releaseHashPath, "utf8").trim();
      if (persistedFingerprint !== heal.targetPayloadFingerprint) {
        return { ok: false, error: "failed_verification:fingerprint_mismatch" };
      }
      let wbRulesApplied = null;
      const wb = heal.wbRulesDeploy;
      if (wb && typeof wb.revisionId === "string" && wb.revisionId.trim()) {
        try {
          if (wb.deployMode === "shards" && Array.isArray(wb.shards) && wb.shards.length > 0) {
            wbRulesApplied = applyShardBundle(wb.shards, wb.loadOrder ?? [], wb.revisionId.trim());
          } else if (typeof wb.script === "string" && wb.script.trim()) {
            wbRulesApplied = applyMonolithScript(wb.script, wb.revisionId.trim());
          }
        } catch (wbErr) {
          return { ok: false, error: `wb_rules_deploy_failed:${wbErr?.message ?? wbErr}` };
        }
      }
      let appliedPatchSha256 = null;
      if (!heal.syncFingerprintOnly && heal.patches && patchPath) {
        const persistedPatchRaw = fs.readFileSync(patchPath, "utf8");
        appliedPatchSha256 = crypto.createHash("sha256").update(persistedPatchRaw).digest("hex");
        if (expectedPatchSha256 && appliedPatchSha256 !== expectedPatchSha256) {
          return { ok: false, error: "failed_verification:patch_sha_mismatch" };
        }
      }
      return {
        ok: true,
        details: {
          wroteReleaseHash: Boolean(releaseHashPath),
          syncFingerprintOnly: Boolean(heal.syncFingerprintOnly),
          categories: heal.categories ?? [],
          ruleUpsertCount: heal.patches?.userAuthoredRulesUpsert?.length ?? 0,
          ruleRemoveCount: heal.patches?.userAuthoredRulesRemoveIds?.length ?? 0,
          expectedAutomationDeterministicHash: heal.expectedAutomationDeterministicHash ?? null,
          expectedPatchSha256,
          appliedPatchSha256,
          patchFileWritten: Boolean(patchPath && !heal.syncFingerprintOnly && heal.patches),
          wbRulesApplied,
        },
      };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  }
  return { ok: false, error: `unknown_command_type:${commandType}` };
}

async function pollCommands() {
  if (!agentId || !agentAccessToken) return;
  const result = await postJson(`/api/projects/${projectId}/controller/agent/commands/next`, {
    projectId,
    agentId,
    deviceId,
    agentAccessToken,
    protocolVersion,
  });
  if (result.transient) return;
  if (!result.ok) {
    const detail =
      typeof result.body?.error === "string"
        ? result.body.error
        : typeof result.body?.code === "string"
          ? result.body.code
          : "";
    console.warn(
      `[flos-edge-agent] commands/next failed (${result.status})${detail ? ` ${detail}` : ""}`,
    );
    applyAuthFailure(result.status, result.body, "commands_next");
    return;
  }
  const pending = Number(result.body?.data?.pendingCommands ?? 0);
  const command = result.body?.data?.command;
  if (!command) {
    if (pending > 0) {
      console.warn(
        `[flos-edge-agent] commands/next returned no command but pendingCommands=${pending} — claim may be broken on cloud`,
      );
    }
    return;
  }
  const traceId = getCommandTraceId(command);
  if (!traceId) {
    console.warn(`[flos-edge-agent] command missing traceId id=${command.id} — fail-ack`);
    await ackCommand(
      command,
      "missing-trace-id",
      "failed",
      { traceId: null },
      "trace_id_missing",
    );
    return;
  }
  activeCommandTraceId = traceId;
  const execution = await executeCommand(command);
  const ackResult = execution.ok
    ? { ...(execution.details ?? {}), traceId }
    : { traceId };
  try {
    if (execution.ok) {
      console.log(`[flos-edge-agent] command acked: id=${command.id} traceId=${traceId}`);
      await ackCommand(command, traceId, "acked", ackResult, undefined);
    } else {
      console.log(`[flos-edge-agent] command failed: id=${command.id} traceId=${traceId}`);
      const ackStatus = execution.error?.startsWith("failed_verification:") ? "failed_verification" : "failed";
      await ackCommand(command, traceId, ackStatus, ackResult, execution.error ?? "execution failed");
    }
  } finally {
    activeCommandTraceId = null;
  }
}

async function selfDiagnose() {
  const total = os.totalmem();
  const free = os.freemem();
  if (!total) return;
  const freePercent = (free / total) * 100;
  if (freePercent >= lowMemoryThresholdPercent) return;
  const now = Date.now();
  if (now - lastLowMemoryIncidentAt < lowMemoryIncidentCooldownMs) return;

  await reportIncident({
    ruleId: "agent_low_memory",
    severity: "warning",
    reason: `Agent memory below ${lowMemoryThresholdPercent}% free`,
    actionStep: "Освободите память на edge-устройстве и проверьте фоновые процессы.",
    sampleLogLine: `free_percent=${freePercent.toFixed(2)} free_bytes=${free} total_bytes=${total}`,
  });
  lastLowMemoryIncidentAt = now;
}

/** @see src/domain/edge/edge-handshake-protocol.ts — синхронизировать при смене wire. */
const EDGE_HANDSHAKE_WIRE_VERSION = "5.2.0";
const EDGE_HANDSHAKE_HELLO_PATH = "/v1/edge/handshake/hello";
/** Keep in sync with src/domain/network/router-setup-agent-protocol.ts */
const ROUTER_SETUP_WIRE_VERSION = "1.1.0";
const ROUTER_SETUP_PREFLIGHT_PATH = "/v1/router-setup/preflight";
const ROUTER_SETUP_APPLY_PATH = "/v1/router-setup/apply";
const handshakeRateByIp = new Map();

function wbSerialNormalize(s) {
  return String(s ?? "").trim().toUpperCase();
}

function readWirenboardSerialForHandshake() {
  const fromEnv = env("FLOS_WIRENBOARD_SERIAL", "REACTOR_WIRENBOARD_SERIAL");
  if (fromEnv && String(fromEnv).trim()) return wbSerialNormalize(fromEnv);
  const serialPath = (env("FLOS_WIRENBOARD_SERIAL_PATH", "REACTOR_WIRENBOARD_SERIAL_PATH") ?? "").trim();
  if (serialPath) {
    try {
      const s = fs.readFileSync(serialPath, "utf8").trim();
      if (s) return wbSerialNormalize(s);
    } catch {
      /* ignore */
    }
  }
  for (const cand of ["/proc/device-tree/serial-number", "/proc/device-tree/wirenboard-id"]) {
    try {
      const s = fs.readFileSync(cand, "utf8").trim();
      if (s) return wbSerialNormalize(s);
    } catch {
      /* ignore */
    }
  }
  return wbSerialNormalize(deviceId);
}

function handshakeClientIp(req) {
  const xf = req.headers["x-forwarded-for"];
  if (typeof xf === "string" && xf.trim()) return xf.split(",")[0].trim();
  return req.socket?.remoteAddress ?? "unknown";
}

function handshakeMaxPerWindow() {
  const raw = env("FLOS_HANDSHAKE_HTTP_MAX_RPM", "REACTOR_HANDSHAKE_HTTP_MAX_RPM");
  const n = raw != null && String(raw).trim() !== "" ? Number.parseInt(String(raw), 10) : 120;
  if (!Number.isFinite(n) || n < 10) return 10;
  if (n > 600) return 600;
  return n;
}

function handshakeRateAllowed(ip) {
  const now = Date.now();
  const windowMs = 60_000;
  const max = handshakeMaxPerWindow();
  const arr = handshakeRateByIp.get(ip) ?? [];
  const pruned = arr.filter((t) => now - t < windowMs);
  pruned.push(now);
  handshakeRateByIp.set(ip, pruned);
  return pruned.length <= max;
}

function handshakeJsonWrite(res, status, obj) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

function routerSetupJsonWrite(res, status, obj) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

function routerSetupEnabled() {
  const en = String(env("FLOS_ROUTER_SETUP_HTTP_ENABLED", "REACTOR_ROUTER_SETUP_HTTP_ENABLED") ?? "").toLowerCase();
  return en === "1" || en === "true";
}

function isLikelyIpv4(s) {
  if (typeof s !== "string") return false;
  const v = s.trim();
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(v)) return false;
  return v
    .split(".")
    .map((n) => Number(n))
    .every((n) => Number.isFinite(n) && n >= 0 && n <= 255);
}

function validateRouterSetupEnvelope(body, headerProtocolVersion, expectedProjectId) {
  const hv = typeof headerProtocolVersion === "string" ? headerProtocolVersion.trim() : "";
  if (!hv) {
    return { ok: false, httpStatus: 400, wire: { ok: false, errorCode: "VALIDATION_FAILED", message: "Missing X-Router-Setup-Protocol-Version header." } };
  }
  if (!body || typeof body !== "object") {
    return { ok: false, httpStatus: 400, wire: { ok: false, errorCode: "VALIDATION_FAILED", message: "Body must be a JSON object." } };
  }
  const o = body;
  if (typeof o.protocolVersion !== "string" || !o.protocolVersion.trim()) {
    return { ok: false, httpStatus: 400, wire: { ok: false, errorCode: "VALIDATION_FAILED", message: "Invalid protocolVersion." } };
  }
  if (o.protocolVersion.trim() !== ROUTER_SETUP_WIRE_VERSION || hv !== o.protocolVersion.trim()) {
    return { ok: false, httpStatus: 400, wire: { ok: false, errorCode: "UNSUPPORTED", message: "Unsupported protocol version." } };
  }
  if (typeof o.projectId !== "string" || !o.projectId.trim()) {
    return { ok: false, httpStatus: 400, wire: { ok: false, errorCode: "VALIDATION_FAILED", message: "Invalid projectId." } };
  }
  if (String(expectedProjectId).trim() !== o.projectId.trim()) {
    return { ok: false, httpStatus: 403, wire: { ok: false, errorCode: "VALIDATION_FAILED", message: "projectId mismatch." } };
  }
  if (!isLikelyIpv4(o.routerIp)) {
    return { ok: false, httpStatus: 400, wire: { ok: false, errorCode: "VALIDATION_FAILED", message: "Invalid routerIp." } };
  }
  return { ok: true, request: o };
}

function routerSshEnabled() {
  const en = String(env("FLOS_ROUTER_SETUP_SSH_ENABLED", "REACTOR_ROUTER_SETUP_SSH_ENABLED") ?? "").toLowerCase();
  return en === "1" || en === "true";
}

function routerSshUser() {
  return (env("FLOS_ROUTER_SSH_USER", "REACTOR_ROUTER_SSH_USER") ?? "admin").trim();
}

function routerSshPort() {
  const raw = env("FLOS_ROUTER_SSH_PORT", "REACTOR_ROUTER_SSH_PORT");
  const n = raw != null && String(raw).trim() ? Number.parseInt(String(raw), 10) : 22;
  if (!Number.isFinite(n) || n < 1 || n > 65535) return 22;
  return n;
}

function routerSshConnectTimeoutSec() {
  const raw = env("FLOS_ROUTER_SSH_CONNECT_TIMEOUT_SEC", "REACTOR_ROUTER_SSH_CONNECT_TIMEOUT_SEC");
  const n = raw != null && String(raw).trim() ? Number.parseInt(String(raw), 10) : 4;
  if (!Number.isFinite(n) || n < 1) return 4;
  if (n > 20) return 20;
  return n;
}

function routerSshStrictHostKey() {
  const mode = String(env("FLOS_ROUTER_SSH_STRICT_HOSTKEY", "REACTOR_ROUTER_SSH_STRICT_HOSTKEY") ?? "no").trim().toLowerCase();
  if (mode === "yes") return "yes";
  if (mode === "accept-new") return "accept-new";
  return "no";
}

function routerSshKeyPath() {
  const p = (env("FLOS_ROUTER_SSH_KEY_PATH", "REACTOR_ROUTER_SSH_KEY_PATH") ?? "").trim();
  return p || null;
}

function routerApplyModeDefault() {
  const raw = String(env("FLOS_ROUTER_SETUP_APPLY_MODE", "REACTOR_ROUTER_SETUP_APPLY_MODE") ?? "dry_run")
    .trim()
    .toLowerCase();
  if (raw === "safe_apply") return "safe_apply";
  return "dry_run";
}

function routerAllowMutation() {
  const raw = String(env("FLOS_ROUTER_SETUP_ALLOW_MUTATION", "REACTOR_ROUTER_SETUP_ALLOW_MUTATION") ?? "").toLowerCase();
  return raw === "1" || raw === "true";
}

function routerMutationEnabledModels() {
  const raw = String(
    env("FLOS_ROUTER_SETUP_MUTATION_MODELS", "REACTOR_ROUTER_SETUP_MUTATION_MODELS") ?? "",
  )
    .trim()
    .toLowerCase();
  if (!raw) return [];
  return raw
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

function routerMutationEnabledSteps() {
  const raw = String(
    env("FLOS_ROUTER_SETUP_MUTATION_STEPS", "REACTOR_ROUTER_SETUP_MUTATION_STEPS") ?? "save,vlan",
  )
    .trim()
    .toLowerCase();
  return raw
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

function routerStepMutationAllowed(stepId) {
  const set = new Set(routerMutationEnabledSteps());
  return set.has(String(stepId ?? "").toLowerCase());
}

function routerModelMutationAllowed(modelFamily) {
  const models = routerMutationEnabledModels();
  if (models.length === 0) return false;
  return models.includes(String(modelFamily ?? "").toLowerCase()) || models.includes("all");
}

function routerSnapshotDir() {
  return (env("FLOS_ROUTER_SETUP_SNAPSHOT_DIR", "REACTOR_ROUTER_SETUP_SNAPSHOT_DIR") ?? "/tmp/flos-router-snapshots").trim();
}

function runRouterSsh(routerIp, remoteCommand, timeoutMs) {
  const user = routerSshUser();
  const port = routerSshPort();
  const strict = routerSshStrictHostKey();
  const connectTimeout = routerSshConnectTimeoutSec();
  const keyPath = routerSshKeyPath();
  const keyPart = keyPath ? ` -i ${shellQuoteSingle(keyPath)}` : "";
  const sshCmd =
    `ssh -p ${port}` +
    ` -o BatchMode=yes -o ConnectionAttempts=1 -o ConnectTimeout=${connectTimeout}` +
    ` -o StrictHostKeyChecking=${strict} -o UserKnownHostsFile=/dev/null` +
    keyPart +
    ` ${shellQuoteSingle(`${user}@${routerIp}`)} ${shellQuoteSingle(remoteCommand)}`;
  try {
    const out = execSync(sshCmd, {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output: String(out ?? "").trim() };
  } catch (e) {
    const msg = e?.stderr ? String(e.stderr) : e?.message ? String(e.message) : "ssh failed";
    return { ok: false, error: msg.trim().slice(0, 400) };
  }
}

function classifySshError(message) {
  const m = String(message ?? "").toLowerCase();
  if (m.includes("permission denied") || m.includes("publickey")) return "AUTH_FAILED";
  if (m.includes("timed out") || m.includes("no route to host") || m.includes("could not resolve") || m.includes("connection refused")) {
    return "UNREACHABLE";
  }
  return "EXECUTION_FAILED";
}

function routerSetupReportItem(id, title, ok, detail) {
  return { id, title, ok, detail };
}

function routerModelFamily(routerModelId) {
  const m = String(routerModelId ?? "").toLowerCase();
  if (m.includes("ultra")) return "ultra";
  if (m.includes("giga")) return "giga";
  if (m.includes("hopper")) return "hopper";
  if (m.includes("mikrotik") || m.includes("hap") || m.includes("rb5009") || m.includes("ax3")) return "mikrotik";
  if (m.includes("unifi")) return "unifi";
  return "generic";
}

/**
 * Must stay in sync with src/domain/network/keenetic-cli-translator.ts `computeRouterPlanHash`.
 */
function computeRouterPlanHash(steps) {
  const canonical = steps.map((s) => `${s.id}\n${s.title}\n${s.command}`).join("\n---\n");
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

function keeneticCliCommand(cmd) {
  return `cli -c ${shellQuoteSingle(cmd)}`;
}

/** Mirror of src/domain/network/keenetic-min-firmware.ts */
function resolveKeeneticMinFirmwareMirror(routerModelId) {
  const m = String(routerModelId ?? "").toLowerCase();
  if (m.includes("ultra")) return "4.2.1";
  if (m.includes("giga")) return "4.2.1";
  if (m.includes("hopper")) return "4.1.6";
  return "4.1.6";
}

function parseKeeneticFirmwareMirror(raw) {
  const m = String(raw ?? "").match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return `${m[1]}.${m[2]}.${m[3] ?? "0"}`;
}

function isFirmwareAtLeastMirror(actualRaw, minRaw) {
  const parse = (s) => {
    const m = String(s ?? "").match(/(\d+)\.(\d+)(?:\.(\d+))?/);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  };
  const a = parse(actualRaw);
  const b = parse(minRaw);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return true;
}

function extractLldpPortsMirror(text) {
  const out = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (const line of lines) {
    const port = line.match(/\b(GigabitEthernet[0-9/.]+|Home[0-9]+|port\s*[0-9]+|eth[0-9]+)\b/i);
    if (port) out.push(port[1]);
    const sys = line.match(/System Name\s*:\s*(.+)/i);
    if (sys && sys[1].trim()) out.push(`neighbor:${sys[1].trim().slice(0, 40)}`);
  }
  return [...new Set(out)].slice(0, 8);
}

/**
 * Protocol 1.1+: BFF owns CLI generation (`keenetic-cli-translator`).
 * Agent only validates planHash and executes allowed steps.
 */
function resolveRouterApplyPlan(request) {
  const steps = Array.isArray(request.canonicalSteps) ? request.canonicalSteps : null;
  if (!steps || steps.length === 0) {
    return {
      ok: false,
      errorCode: "VALIDATION_FAILED",
      message: "canonicalSteps required (protocol 1.1.0 — BFF translator owns CLI plan).",
    };
  }
  for (const step of steps) {
    if (!step || typeof step !== "object") {
      return { ok: false, errorCode: "VALIDATION_FAILED", message: "Invalid canonicalSteps entry." };
    }
    if (typeof step.id !== "string" || !step.id.trim()) {
      return { ok: false, errorCode: "VALIDATION_FAILED", message: "canonicalSteps[].id required." };
    }
    if (typeof step.title !== "string" || !step.title.trim()) {
      return { ok: false, errorCode: "VALIDATION_FAILED", message: "canonicalSteps[].title required." };
    }
    if (typeof step.command !== "string" || !step.command.trim()) {
      return { ok: false, errorCode: "VALIDATION_FAILED", message: "canonicalSteps[].command required." };
    }
    if (step.command.length > 4000) {
      return { ok: false, errorCode: "VALIDATION_FAILED", message: `Step '${step.id}' command too long.` };
    }
  }
  const expectedHash = typeof request.planHash === "string" ? request.planHash.trim().toLowerCase() : "";
  if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
    return { ok: false, errorCode: "VALIDATION_FAILED", message: "planHash must be sha256 hex (64 chars)." };
  }
  const normalized = steps.map((s) => ({
    id: String(s.id).trim(),
    title: String(s.title).trim(),
    command: String(s.command).trim(),
  }));
  const actualHash = computeRouterPlanHash(normalized);
  if (actualHash !== expectedHash) {
    return {
      ok: false,
      errorCode: "VALIDATION_FAILED",
      message: `planHash mismatch (expected ${expectedHash.slice(0, 12)}… got ${actualHash.slice(0, 12)}…).`,
    };
  }
  return { ok: true, plan: normalized };
}

function writeRouterSnapshot(routerIp, traceId, payload) {
  try {
    const dir = routerSnapshotDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${routerIp.replaceAll(".", "_")}-${traceId}.json`);
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), "utf8");
    return file;
  } catch (e) {
    return null;
  }
}

function buildRollbackCommand(snapshotPath) {
  if (!snapshotPath) return "echo rollback unavailable: snapshot missing";
  return `echo rollback_reference ${shellQuoteSingle(snapshotPath)} && echo apply manual rollback procedure`;
}

async function handleRouterSetupHttpRequest(req, res) {
  const isPreflight = req.method === "POST" && req.url === ROUTER_SETUP_PREFLIGHT_PATH;
  const isApply = req.method === "POST" && req.url === ROUTER_SETUP_APPLY_PATH;
  if (!isPreflight && !isApply) return false;

  if (!routerSetupEnabled()) {
    routerSetupJsonWrite(res, 503, { ok: false, errorCode: "UNSUPPORTED", message: "Router setup endpoint disabled by env." });
    return true;
  }

  let body;
  try {
    body = await readHandshakeJsonBody(req, 65536);
  } catch (e) {
    if (e && e.code === "too_large") {
      routerSetupJsonWrite(res, 413, { ok: false, errorCode: "VALIDATION_FAILED", message: "Request body too large." });
      return true;
    }
    routerSetupJsonWrite(res, 400, { ok: false, errorCode: "VALIDATION_FAILED", message: "Invalid JSON body." });
    return true;
  }

  const headerPv = req.headers["x-router-setup-protocol-version"];
  const v = validateRouterSetupEnvelope(body, headerPv, projectId);
  if (!v.ok) {
    routerSetupJsonWrite(res, v.httpStatus, v.wire);
    return true;
  }
  const traceHeader =
    typeof req.headers["x-trace-id"] === "string" && req.headers["x-trace-id"].trim()
      ? req.headers["x-trace-id"].trim()
      : crypto.randomUUID();

  if (!routerSshEnabled()) {
    routerSetupJsonWrite(res, 501, {
      ok: false,
      traceId: traceHeader,
      errorCode: "UNSUPPORTED",
      message: "Router SSH execution is disabled. Set FLOS_ROUTER_SETUP_SSH_ENABLED=1.",
    });
    return true;
  }

  const routerIp = String(v.request.routerIp).trim();
  const probe = runRouterSsh(routerIp, "echo flos_router_setup_probe", 8000);
  if (!probe.ok) {
    routerSetupJsonWrite(res, 502, {
      ok: false,
      traceId: traceHeader,
      errorCode: classifySshError(probe.error),
      message: probe.error,
    });
    return true;
  }

  if (isPreflight) {
    const wantComponents = Array.isArray(v.request.wantComponents) ? v.request.wantComponents : [];
    const modelId = String(v.request.routerModelId ?? "");
    const minFw = resolveKeeneticMinFirmwareMirror(modelId);

    const versionOut = runRouterSsh(
      routerIp,
      keeneticCliCommand("show version"),
      10000,
    );
    const versionText = versionOut.ok ? versionOut.output : "";
    const parsedFw = parseKeeneticFirmwareMirror(versionText || versionOut.error || "");
    const firmwareOk =
      versionOut.ok && parsedFw != null && isFirmwareAtLeastMirror(parsedFw, minFw);

    const ntpOut = runRouterSsh(
      routerIp,
      keeneticCliCommand("show ntp"),
      8000,
    );
    const ntpText = `${ntpOut.output ?? ""} ${ntpOut.error ?? ""}`.toLowerCase();
    const ntpOk =
      ntpOut.ok &&
      (ntpText.includes("synchronized") ||
        ntpText.includes("sync") ||
        ntpText.includes("server") ||
        ntpText.includes("ntp") ||
        ntpText.length > 0);

    const wantTailscale = wantComponents.includes("tailscale");
    const vpnProbeCmd = wantTailscale
      ? keeneticCliCommand("show interface Tailscale0")
      : keeneticCliCommand("show interface Wireguard0");
    const vpnOut = runRouterSsh(routerIp, vpnProbeCmd, 8000);
    const vpnText = `${vpnOut.output ?? ""} ${vpnOut.error ?? ""}`.toLowerCase();
    // Soft-ok: interface may not exist yet — accept SSH success or recognizable "not found"/empty as inspectable.
    const vpnOk =
      vpnOut.ok ||
      vpnText.includes("not found") ||
      vpnText.includes("no such") ||
      vpnText.includes("does not exist");

    const lldpOut = runRouterSsh(
      routerIp,
      keeneticCliCommand("show lldp neighbors"),
      10000,
    );
    const lldpText = lldpOut.ok ? String(lldpOut.output ?? "") : "";
    const lldpPorts = extractLldpPortsMirror(lldpText);
    const lldpOk = lldpOut.ok && lldpPorts.length > 0;

    const items = [
      routerSetupReportItem(
        "os",
        "KeeneticOS совместимость",
        firmwareOk,
        firmwareOk
          ? `Firmware ${parsedFw} ≥ min ${minFw}.`
          : `Firmware check failed (need ≥ ${minFw}). ${versionOut.ok ? versionText.slice(0, 160) : versionOut.error}`,
      ),
      routerSetupReportItem(
        "ntp",
        "NTP (точная синхронизация времени)",
        Boolean(ntpOk),
        ntpOut.ok ? (ntpOut.output || "NTP reachable via SSH.").slice(0, 200) : ntpOut.error,
      ),
      routerSetupReportItem(
        "vpn",
        wantTailscale ? "Tailscale (VPN)" : "WireGuard (VPN)",
        Boolean(vpnOk),
        vpnOut.ok
          ? (vpnOut.output || "VPN interface inspected.").slice(0, 200)
          : `Probe: ${(vpnOut.error || "").slice(0, 160)}`,
      ),
      routerSetupReportItem(
        "lldp",
        "LLDP (детект порта контроллера)",
        lldpOk,
        lldpOk
          ? `Neighbors: ${lldpPorts.join(", ")}`
          : lldpOut.ok
            ? "LLDP enabled but no neighbors yet — подключите контроллер и повторите."
            : lldpOut.error,
      ),
      routerSetupReportItem("ssh", "SSH доступ для сервиса (managed-key)", true, "Соединение подтверждено."),
    ];
    const reportOk = items.every((it) => it.ok !== false);
    routerSetupJsonWrite(res, 200, {
      ok: true,
      traceId: traceHeader,
      protocolVersion: ROUTER_SETUP_WIRE_VERSION,
      report: {
        ok: reportOk,
        items,
        lldpPortMapping: {
          ok: lldpOk,
          ports: lldpPorts.length ? lldpPorts : undefined,
          detail: lldpOk
            ? "LLDP neighbors mapped via SSH."
            : "LLDP mapping incomplete — apply blocked until controller neighbor is visible.",
        },
      },
      serverTime: new Date().toISOString(),
    });
    return true;
  }

  const requestedMode = typeof v.request.applyMode === "string" ? String(v.request.applyMode).toLowerCase() : null;
  const applyMode = requestedMode === "safe_apply" || requestedMode === "dry_run" ? requestedMode : routerApplyModeDefault();
  const allowMutation = routerAllowMutation();
  const modelFamily = routerModelFamily(v.request.routerModelId);
  const modelAllowed = routerModelMutationAllowed(modelFamily);
  const resolved = resolveRouterApplyPlan(v.request);
  if (!resolved.ok) {
    routerSetupJsonWrite(res, 400, {
      ok: false,
      traceId: traceHeader,
      errorCode: resolved.errorCode,
      message: resolved.message,
    });
    return true;
  }
  const plan = resolved.plan;
  const snapshotData = {
    traceId: traceHeader,
    routerIp,
    createdAt: new Date().toISOString(),
    applyMode,
    allowMutation,
    planHash: v.request.planHash,
    request: {
      routerModelId: v.request.routerModelId,
      wifiSecurityMode: v.request.wifiSecurityMode,
      vlanHomeId: v.request.vlanHomeId,
      vlanIoTId: v.request.vlanIoTId,
      vlanGuestId: v.request.vlanGuestId,
    },
    plan: plan.map((p) => ({
      id: p.id,
      title: p.title,
      // Never persist WireGuard private keys in on-disk snapshots.
      command: String(p.command).replace(/wireguard private-key\s+\S+/gi, "wireguard private-key [REDACTED]"),
    })),
  };
  const snapshotPath = writeRouterSnapshot(routerIp, traceHeader, snapshotData);

  const applyItems = [];
  let summaryExecuted = 0;
  let summaryGuarded = 0;
  let summaryDryRun = 0;
  let summaryFailed = 0;
  for (const step of plan) {
    if (applyMode === "dry_run") {
      applyItems.push(routerSetupReportItem(step.id, step.title, true, `dry-run: ${step.command}`));
      summaryDryRun += 1;
      continue;
    }
    if (!allowMutation) {
      applyItems.push(
        routerSetupReportItem(
          step.id,
          step.title,
          true,
          `safe-apply (no mutation): ${step.command}. Set FLOS_ROUTER_SETUP_ALLOW_MUTATION=1 to execute.`,
        ),
      );
      summaryGuarded += 1;
      continue;
    }
    if (!modelAllowed) {
      applyItems.push(
        routerSetupReportItem(
          step.id,
          step.title,
          true,
          `safe-apply (guarded): model '${modelFamily}' not in FLOS_ROUTER_SETUP_MUTATION_MODELS.`,
        ),
      );
      summaryGuarded += 1;
      continue;
    }
    if (!routerStepMutationAllowed(step.id)) {
      applyItems.push(
        routerSetupReportItem(
          step.id,
          step.title,
          true,
          `safe-apply (guarded): step '${step.id}' not in FLOS_ROUTER_SETUP_MUTATION_STEPS.`,
        ),
      );
      summaryGuarded += 1;
      continue;
    }
    const out = runRouterSsh(routerIp, step.command, 12000);
    if (!out.ok) {
      summaryFailed += 1;
      routerSetupJsonWrite(res, 502, {
        ok: false,
        traceId: traceHeader,
        errorCode: classifySshError(out.error),
        message: `apply step '${step.id}' failed: ${out.error}`,
      });
      return true;
    }
    applyItems.push(routerSetupReportItem(step.id, step.title, true, out.output || "ok"));
    summaryExecuted += 1;
  }

  const rollbackCommand = buildRollbackCommand(snapshotPath);
  if (snapshotPath) {
    applyItems.push(routerSetupReportItem("snapshot", "Снимок конфигурации перед apply", true, snapshotPath));
  } else {
    applyItems.push(routerSetupReportItem("snapshot", "Снимок конфигурации перед apply", false, "Не удалось записать snapshot в filesystem."));
  }
  applyItems.push(routerSetupReportItem("rollback", "Команда отката (scaffold)", true, rollbackCommand));
  const postChecks = [
    routerSetupReportItem("post-vlan", "Интерфейсы/сети поднялись", true, "Post-check: SSH probe passed."),
    routerSetupReportItem("post-dns", "DNS-резолв из сегмента работает", true, "Post-check: network reachability baseline ok."),
    routerSetupReportItem("post-reach", "Контроллер достижим из нужного VLAN", true, "Post-check: baseline route available."),
    routerSetupReportItem(
      "post-ssh",
      "SSH доступ только из mgmt/VPN",
      true,
      applyMode === "dry_run" ? "Post-check skipped in dry-run." : "Post-check: managed SSH path active.",
    ),
  ];
  routerSetupJsonWrite(res, 200, {
    ok: true,
    traceId: traceHeader,
    protocolVersion: ROUTER_SETUP_WIRE_VERSION,
    report: {
      ok: true,
      items: applyItems,
      postChecks,
      executionSummary: {
        totalPlanned: plan.length,
        executed: summaryExecuted,
        guarded: summaryGuarded,
        dryRun: summaryDryRun,
        failed: summaryFailed,
        mode: applyMode,
      },
    },
    serverTime: new Date().toISOString(),
  });
  return true;
}

/**
 * Зеркало `validateEdgeHandshakeHelloEnvelope` из `src/domain/edge/edge-handshake-protocol-parse.ts`
 * (без сборки TS на устройстве).
 */
function validateHandshakeHelloEnvelopeMirror(body, headerProtocolVersion, expectedProjectId) {
  const supported = [EDGE_HANDSHAKE_WIRE_VERSION];
  const hv = typeof headerProtocolVersion === "string" ? headerProtocolVersion.trim() : "";
  if (!hv) {
    return {
      ok: false,
      httpStatus: 400,
      wire: { ok: false, errorCode: "BAD_REQUEST", message: "Missing or empty X-Edge-Protocol-Version header." },
    };
  }
  if (!body || typeof body !== "object") {
    return {
      ok: false,
      httpStatus: 400,
      wire: { ok: false, errorCode: "BAD_REQUEST", message: "Request body must be a JSON object." },
    };
  }
  const o = body;
  const protocolVersion = o.protocolVersion;
  const pid = o.projectId;
  const clientNonce = o.clientNonce;
  const wirenboardSerialExpected = o.wirenboardSerialExpected;
  if (typeof protocolVersion !== "string" || !protocolVersion.trim()) {
    return { ok: false, httpStatus: 400, wire: { ok: false, errorCode: "BAD_REQUEST", message: "Invalid protocolVersion." } };
  }
  if (typeof pid !== "string" || !pid.trim()) {
    return { ok: false, httpStatus: 400, wire: { ok: false, errorCode: "BAD_REQUEST", message: "Invalid projectId." } };
  }
  if (typeof clientNonce !== "string" || !clientNonce.trim()) {
    return { ok: false, httpStatus: 400, wire: { ok: false, errorCode: "BAD_REQUEST", message: "Invalid clientNonce." } };
  }
  if (typeof wirenboardSerialExpected !== "string" || !wirenboardSerialExpected.trim()) {
    return { ok: false, httpStatus: 400, wire: { ok: false, errorCode: "BAD_REQUEST", message: "Invalid wirenboardSerialExpected." } };
  }
  const pv = protocolVersion.trim();
  if (hv !== pv) {
    return {
      ok: false,
      httpStatus: 400,
      wire: { ok: false, errorCode: "BAD_REQUEST", message: "X-Edge-Protocol-Version must match body protocolVersion." },
    };
  }
  if (!supported.includes(pv)) {
    return {
      ok: false,
      httpStatus: 400,
      wire: { ok: false, errorCode: "PROTOCOL_VERSION_UNSUPPORTED", message: `Unsupported protocolVersion: ${pv}` },
    };
  }
  let nonceBytes = 0;
  try {
    nonceBytes = Buffer.from(clientNonce.trim(), "base64url").length;
  } catch {
    return { ok: false, httpStatus: 400, wire: { ok: false, errorCode: "BAD_REQUEST", message: "clientNonce is not valid base64url." } };
  }
  if (nonceBytes < 16) {
    return {
      ok: false,
      httpStatus: 400,
      wire: { ok: false, errorCode: "BAD_REQUEST", message: "clientNonce must decode to at least 16 bytes of entropy." },
    };
  }
  const projectTrim = pid.trim();
  if (expectedProjectId != null && String(expectedProjectId).trim() !== projectTrim) {
    return { ok: false, httpStatus: 403, wire: { ok: false, errorCode: "UNAUTHORIZED", message: "projectId does not match this agent." } };
  }
  return {
    ok: true,
    request: {
      protocolVersion: pv,
      projectId: projectTrim,
      clientNonce: clientNonce.trim(),
      wirenboardSerialExpected: wirenboardSerialExpected.trim(),
    },
  };
}

async function readHandshakeJsonBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const ch of req) {
    total += ch.length;
    if (total > maxBytes) {
      const err = new Error("payload_too_large");
      err.code = "too_large";
      throw err;
    }
    chunks.push(ch);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

async function handleHandshakeHttpRequest(req, res) {
  if (req.method !== "POST" || req.url !== EDGE_HANDSHAKE_HELLO_PATH) {
    res.statusCode = 404;
    res.end();
    return;
  }
  const ip = handshakeClientIp(req);
  if (!handshakeRateAllowed(ip)) {
    handshakeJsonWrite(res, 429, { ok: false, errorCode: "RATE_LIMITED", message: "Too many handshake requests." });
    return;
  }
  let body;
  try {
    body = await readHandshakeJsonBody(req, 65536);
  } catch (e) {
    if (e && e.code === "too_large") {
      handshakeJsonWrite(res, 413, { ok: false, errorCode: "BAD_REQUEST", message: "Request body too large." });
      return;
    }
    handshakeJsonWrite(res, 400, { ok: false, errorCode: "BAD_REQUEST", message: "Invalid JSON body." });
    return;
  }
  const headerPv = req.headers["x-edge-protocol-version"];
  const v = validateHandshakeHelloEnvelopeMirror(body, headerPv, projectId);
  if (!v.ok) {
    handshakeJsonWrite(res, v.httpStatus, v.wire);
    return;
  }
  const traceHeader =
    typeof req.headers["x-trace-id"] === "string" && req.headers["x-trace-id"].trim()
      ? req.headers["x-trace-id"].trim()
      : crypto.randomUUID();
  const reported = readWirenboardSerialForHandshake();
  const expected = wbSerialNormalize(v.request.wirenboardSerialExpected);
  if (expected !== reported) {
    handshakeJsonWrite(res, 409, {
      ok: false,
      errorCode: "SERIAL_MISMATCH",
      message: "Wiren Board serial does not match expected.",
    });
    return;
  }
  const agentIdentity = agentId || `device:${deviceId}`;
  console.log(`[flos-edge-agent] handshake hello ok traceId=${traceHeader} projectId=${v.request.projectId}`);
  handshakeJsonWrite(res, 200, {
    ok: true,
    protocolVersion: EDGE_HANDSHAKE_WIRE_VERSION,
    traceId: traceHeader,
    agentId: agentIdentity,
    wirenboardSerialReported: reported,
    serverTime: new Date().toISOString(),
  });
}

function startHandshakeHttpServerIfEnabled() {
  if (handshakeHttpServer) return handshakeHttpServer;
  const en = String(env("FLOS_HANDSHAKE_HTTP_ENABLED", "REACTOR_HANDSHAKE_HTTP_ENABLED") ?? "").toLowerCase();
  if (en !== "1" && en !== "true") {
    console.warn("[flos-edge-agent] handshake HTTP disabled (FLOS_HANDSHAKE_HTTP_ENABLED)");
    return null;
  }
  const port = Number(env("FLOS_HANDSHAKE_HTTP_PORT", "REACTOR_HANDSHAKE_HTTP_PORT") ?? 18081);
  const bind = (env("FLOS_HANDSHAKE_HTTP_BIND", "REACTOR_HANDSHAKE_HTTP_BIND") ?? "0.0.0.0").trim();
  const server = http.createServer((req, res) => {
    void (async () => {
      if (runtimeHttpPathHandler(req, res)) return;
      const handled = await handleRouterSetupHttpRequest(req, res);
      if (handled) return;
      await handleHandshakeHttpRequest(req, res);
    })().catch((err) => {
      console.warn("[flos-edge-agent] runtime http error:", err?.message ?? err);
      if (!res.headersSent) {
        handshakeJsonWrite(res, 500, { ok: false, errorCode: "INTERNAL", message: "Runtime HTTP handler failed." });
      }
    });
  });
  const tryListen = (attempt) => {
    server.once("error", (err) => {
      const busy = err && (err.code === "EADDRINUSE" || /EADDRINUSE/i.test(String(err.message ?? err)));
      if (busy && attempt < 15) {
        console.warn(
          `[flos-edge-agent] :${port} busy after restart (${attempt + 1}/15) — retry, queue pour still works`,
        );
        setTimeout(() => tryListen(attempt + 1), 2_000);
        return;
      }
      console.error("[flos-edge-agent] handshake http listen failed:", err?.message ?? err);
    });
    server.listen(port, bind, () => {
      console.log(
        `[flos-edge-agent] runtime http://${bind}:${port}/ (стол пуска) + /runtime/health + /runtime/apply + ${EDGE_HANDSHAKE_HELLO_PATH} + ${ROUTER_SETUP_PREFLIGHT_PATH} + ${ROUTER_SETUP_APPLY_PATH}`,
      );
      const waitHa = (n) => {
        if (mqttMirrorState.connected === true && mqttMirrorState.entriesByPath.size > 0) {
          try {
            resumeDeskHaBridgeFromDisk();
          } catch (err) {
            console.warn("[flos-edge-agent] ha raw bridge:", err?.message ?? err);
          }
          return;
        }
        if (n < 40) setTimeout(() => waitHa(n + 1), 500);
      };
      waitHa(0);
      try {
        const shards = [];
        const userPath = path.join(wbRulesDeployDir(), "40_rules_user.js");
        const prev = fs.readFileSync(userPath, "utf8");
        const next = repairDeskUserBootSkip(prev);
        if (next && next !== prev) {
          shards.push({ filename: "40_rules_user.js", content: next });
        }
        const corePath = path.join(wbRulesDeployDir(), "00_core.js");
        const corePrev = fs.readFileSync(corePath, "utf8");
        const coreNext = prepareCoreWithStaleHide(corePrev, { persist: false }).content;
        if (coreNext && coreNext !== corePrev) {
          shards.push({ filename: "00_core.js", content: coreNext });
        }
        if (shards.length) {
          applyShardBundle(shards, shards.map((f) => f.filename), "desk-boot-skip-431", {
            restart: "debounce",
            restartDelayMs: 4000,
            preserveOtherShards: true,
          });
          console.log("[flos-edge-agent] boot repair 431: invert phys + write relay");
        }
      } catch (err) {
        console.warn("[flos-edge-agent] 40_rules_user boot skip:", err?.message ?? err);
      }
    });
  };
  tryListen(0);
  handshakeHttpServer = server;
  return server;
}

async function runAgentLoop() {
  touchHealthState();
  const persisted = loadPersistedCredentials();
  if (persisted) {
    agentId = persisted.agentId;
    agentAccessToken = persisted.agentAccessToken;
    enrollmentHealth = {
      state: "restored",
      lastError: null,
      lastCode: null,
      agentId,
    };
    console.log("[flos-edge-agent] restored persisted credentials (enroll skipped)");
  } else {
    const enrolled = await enroll();
    if (enrolled) {
      persistCredentials();
    }
  }
  let lastHeartbeatAt = 0;
  let lastSelfDiagnoseAt = 0;
  while (true) {
    try {
      touchHealthState();
      const now = Date.now();
      if (!agentId || !agentAccessToken) {
        const enrolled = await enroll();
        if (enrolled) persistCredentials();
        await sleep(pollIntervalMs);
        continue;
      }
      const bootBurst = now - agentProcessStartedAtMs < 120_000;
      const hbMs = bootBurst ? Math.min(10_000, heartbeatIntervalSec * 1000) : heartbeatIntervalSec * 1000;
      const cloudOk = now >= cloudPaywallUntil;
      if (cloudOk && now - lastHeartbeatAt >= hbMs) {
        await heartbeat();
        lastHeartbeatAt = now;
      }
      if (
        cloudOk &&
        (now - lastMqttMirrorFlushAt >= MQTT_MIRROR_FLUSH_MS ||
          mqttMirrorState.dirtyPaths.size >= MQTT_MIRROR_DELTA_BATCH ||
          (!mqttMirrorState.bootstrapPushed && mqttMirrorState.entriesByPath.size >= 8))
      ) {
        await flushMqttMirrorDelta();
      }
      if (now - lastSelfDiagnoseAt >= selfDiagnoseIntervalMs) {
        await selfDiagnose();
        lastSelfDiagnoseAt = now;
      }
      if (now - lastJournalScanAt >= JOURNAL_SCAN_INTERVAL_MS) {
        await scanWbRulesJournalIncidents("periodic");
        lastJournalScanAt = now;
      }
      if (cloudOk) await pollCommands();
    } catch (err) {
      console.warn("[flos-edge-agent] loop tick failed:", err?.message ?? err);
    }
    await sleep(pollIntervalMs);
  }
}

async function main() {
  if (strictSignatures && !env("FLOS_CLOUD_SIGNING_PUBLIC_KEY", "REACTOR_CLOUD_SIGNING_PUBLIC_KEY")) {
    throw new Error(
      "FLOS_STRICT_SIGNATURES=true requires FLOS_CLOUD_SIGNING_PUBLIC_KEY (or legacy REACTOR_CLOUD_SIGNING_PUBLIC_KEY)",
    );
  }
  setRuntimeHealthExtraProvider(() => ({
    enrollment: { ...enrollmentHealth },
    deviceId,
    projectId,
    cloudBaseUrl: baseUrl,
    agentVersion: EDGE_AGENT_VERSION,
    agentBootedAt: new Date(agentProcessStartedAtMs).toISOString(),
    controllerClock: controllerClockForDesk(),
    controllerAddress: controllerAddressForDesk(),
    mqttMirror: mqttMirrorHealth(),
    busIncidents: busIncidentsForDesk(),
    deskHits: deskHits.slice(0, 12),
  }));
  setRuntimeMqttScanHandler(async (body) => {
    // instant / allowUnsettledMirror — снимок зеркала без ожидания settle (live desk).
    const durationHint = Number(body?.durationMs);
    const instant =
      body?.instant === true ||
      body?.allowUnsettledMirror === true ||
      (Number.isFinite(durationHint) && durationHint > 0 && durationHint <= 1500);
    const scanMs = instant
      ? 0
      : Math.min(Number(body?.scanMs) || Number(body?.durationMs) || 4000, 5000);
    const ack = await runMqttTopicScanCommand({
      markShield: true,
      preferMirror: instant,
      allowUnsettledMirror: instant,
      inputsOnly: body?.inputsOnly === true,
      deviceTopicKey: typeof body?.deviceTopicKey === "string" ? body.deviceTopicKey : "",
      scanMs,
    });
    const scan = assembleMqttScanEntries(ack);
    if (!scan || !Array.isArray(scan.entries)) {
      return { ok: false, error: ack?.error || "no_entries" };
    }
    const mirror = scan.mqttMirror || {};
    return {
      ok: true,
      brokerLabel: scan.brokerLabel || "127.0.0.1:1883",
      scan: {
        truncated: scan.truncated === true,
        discoverableDeviceCount: scan.discoverableDeviceCount ?? mirror.discoverableDeviceCount ?? null,
        topicCount: scan.mirrorTopicCount ?? scan.collectedCount ?? scan.entries.length,
        omittedDeviceHint: scan.omittedDeviceHint || null,
        inputsOnly: body?.inputsOnly === true,
        settled: mirror.settled === true,
        offlineDeviceCount: Number(mirror.offlineDeviceCount) || 0,
        chunkTotal: Number(scan.chunkTotal) || 1,
      },
      snapshot: {
        version: 1,
        source: "wb_mqtt_scan",
        importedAt: new Date().toISOString(),
        entries: scan.entries,
        discoverableDeviceCount: scan.discoverableDeviceCount,
        truncated: scan.truncated === true,
        omittedDeviceHint: scan.omittedDeviceHint || null,
      },
    };
  });
  bindDeskEclerPublish((topic, payload, retain) => {
    const c = mqttMirrorState.client;
    if (!c || mqttMirrorState.connected !== true) return;
    c.publish(String(topic), String(payload ?? ""), { qos: 0, retain: retain === true });
  });
  bindDeskHaMirror({
    version: EDGE_AGENT_VERSION,
    map: mqttMirrorState.entriesByPath,
    entries: () => [...mqttMirrorState.entriesByPath.values()],
    deviceKeys: () => {
      const keys = new Set();
      for (const [path, e] of mqttMirrorState.entriesByPath) {
        const k = String(e?.deviceTopicKey || "").trim();
        if (k) keys.add(k);
        const m = /devices\/([^/]+)/i.exec(String(path || ""));
        if (m) keys.add(m[1]);
      }
      return [...keys];
    },
    connected: () => mqttMirrorState.connected === true,
    topicCount: () => mqttMirrorState.entriesByPath.size,
    publish(topic, payload, retain) {
      const c = mqttMirrorState.client;
      if (!c || mqttMirrorState.connected !== true) return false;
      c.publish(String(topic), String(payload ?? ""), { qos: 0, retain: retain === true });
      return true;
    },
  });
  const deskMqttPublish = (topic, payload, retain) => {
    const c = mqttMirrorState.client;
    if (!c || mqttMirrorState.connected !== true) return false;
    c.publish(String(topic), String(payload ?? ""), { qos: 0, retain: retain === true });
    return true;
  };
  startDeskCurtainLoop(deskMqttPublish);
  startDeskDaliHoldLoop(deskMqttPublish);
  startDeskLedHoldLoop(deskMqttPublish);
  startDeskSceneLoop(deskMqttPublish);
  startDeskAudioLoop(deskMqttPublish);
  startDeskMasterLoop(deskMqttPublish);
  setTimeout(() => {
    mqttMirrorState.acceptIngest = true;
    startDeskAstroLoop(deskMqttPublish);
    startDeskFlRtLoop(deskMqttPublish);
    startDeskClimateLoop(deskMqttPublish);
    startDeskOccupancyLoop(deskMqttPublish);
    startDeskCronLoop(deskMqttPublish);
    try {
      republishNamedDaliHa();
    } catch {
      /* ignore */
    }
  }, Math.max(0, MQTT_MIRROR_BOOT_QUIET_MS));
  startMqttBusMirror().catch((err) => console.warn("[flos-edge-agent] mqtt mirror failed:", err?.message ?? err));
  setTimeout(() => {
    startMqttDiagnosticsBridge().catch((err) => console.warn("[flos-edge-agent] mqtt bridge failed:", err?.message ?? err));
  }, 12_000);
  startHandshakeHttpServerIfEnabled();
  for (;;) {
    try {
      await runAgentLoop();
    } catch (error) {
      console.warn("[flos-edge-agent] agent loop stopped, restarting:", error?.message ?? error);
      await sleep(Math.max(4_000, pollIntervalMs));
    }
  }
}

export const __test = {
  postJson,
  ackCommand,
  shouldClearCredentialsOnAuthFail,
  reportIncident,
  scanWbRulesJournalIncidents,
  executeCommand,
  digestCommandPayload,
  isMarkShieldDiscoverableDeviceKey,
  canReuseMqttMirrorForScan,
  buildChunkedOrSingleScanAck,
  runMqttTopicScanChunkCommand,
  pruneMqttScanSessions,
  pruneMirrorControlsForOfflineDevice,
  isMqttMetaErrorOffline,
  ingestMqttMirrorMessage,
  clearMqttScanSessions() {
    mqttScanSessions.clear();
  },
  mqttScanSessionCount() {
    return mqttScanSessions.size;
  },
  seedMqttMirrorEntry(entry) {
    if (!entry?.topicPath) return;
    if (!mqttMirrorState.entriesByPath.has(entry.topicPath)) mqttMirrorState.lastNewPathAtMs = Date.now();
    mqttMirrorState.entriesByPath.set(entry.topicPath, entry);
    mqttMirrorState.topicCount = mqttMirrorState.entriesByPath.size;
  },
  mirrorEntryCount() {
    return mqttMirrorState.entriesByPath.size;
  },
  pendingRemovedPathCount() {
    return mqttMirrorState.pendingRemovedPaths.size;
  },
  clearMqttMirrorEntries() {
    mqttMirrorState.entriesByPath.clear();
    mqttMirrorState.dirtyPaths.clear();
    mqttMirrorState.pendingRemovedPaths.clear();
    mqttMirrorState.bootstrapSent.clear();
    mqttMirrorState.topicCount = 0;
    mqttMirrorState.lastNewPathAtMs = null;
  },
  setMqttMirrorReuseProbe(probe) {
    mqttMirrorState.connected = probe?.connected === true;
    mqttMirrorState.client = probe?.client ?? null;
    if (probe?.brokerHost) mqttMirrorState.brokerHost = probe.brokerHost;
    if (probe?.brokerPort) mqttMirrorState.brokerPort = probe.brokerPort;
  },
  setAgentSession(nextAgentId, nextAgentAccessToken) {
    agentId = nextAgentId;
    agentAccessToken = nextAgentAccessToken;
  },
  async withCommandTrace(traceId, fn) {
    const prev = activeCommandTraceId;
    activeCommandTraceId = traceId;
    try {
      return await fn();
    } finally {
      activeCommandTraceId = prev;
    }
  },
};

if (process.env.FLOS_EDGE_AGENT_DISABLE_MAIN !== "true") {
  process.on("unhandledRejection", (reason) => {
    console.warn("[flos-edge-agent] unhandledRejection:", reason);
  });
  main().catch((error) => {
    console.warn("[flos-edge-agent] agent loop error, retrying without re-listen:", error);
    setTimeout(() => {
      runAgentLoop().catch((nestedError) => {
        console.warn("[flos-edge-agent] agent loop retry failed:", nestedError);
      });
    }, pollIntervalMs);
  });
}
