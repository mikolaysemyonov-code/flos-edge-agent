/**
 * Мост: шина щита → Mosquitto на mini-PC (HA). Команды /on обратно.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mqtt from "mqtt";
import { applyMarksToShelves, deskMarkingPath, readDeskMarking } from "./runtime-desk-marking.mjs";
import { daliMqttFromChannel, parseDaliChannelId } from "./runtime-desk-dali.mjs";
import { noteFlRtPhysHold } from "./runtime-desk-pour-flrt.mjs";
import { publishLoadLevel } from "./runtime-desk-pour-virt-mqtt.mjs";
import { daliGroupLevelCommands, daliGroupTempCommands, daliSendCommands, resolveDaliBusId } from "./runtime-desk-dali-rpc.mjs";
import {
  buildHaRawDiscovery,
  ghostHaDiscoveryTopics,
  haDaliFromVirtCell,
  haDaliGroupTarget,
  haDaliCommandFromPayload,
  haDaliEchoIgnored,
  haDaliWantedCommand,
  haDaliHaTitle,
  haDaliUniqueId,
  haDroppedDaliUniqueIds,
  haFanoutTopic,
  haNamedDaliFromShelves,
  legacyHaDaliUniqueIds,
  haDaliTopics,
  haMqttTopicVariants,
  haRawBrightnessControl,
  haRawCanonicalControl,
  haCoverTopics,
  haCoverDriveTopics,
  haRawCurtainIds,
  haRawCurtainPair,
  haRawIsCurtainModule,
  haRawIsDriveControl,
  haRawIsSlavedRelay,
  haRawUniqueId,
  parseHaCoverCommand,
  parseHaDaliCommand,
  isHaRawLoadControl,
  shouldTombstoneHaDiscovery,
  normalizeHaBroker,
  parseHaRawTopic,
} from "./runtime-desk-ha-raw.mjs";
import { expectedDeskOutputIds } from "./runtime-desk-shelves.mjs";
import { deskHaLights, deskHaPouredLoads } from "./runtime-desk-ha-lights.mjs";
import { listDeskSolutions } from "./runtime-desk-solutions.mjs";
import { buildHaClimateDiscovery } from "./runtime-desk-pour-thermostat.mjs";
import { DESK_CLIMATE_IDS } from "./runtime-desk-pour-climate.mjs";
import { liveDeskDeviceKey } from "./runtime-desk-rules-marks.mjs";

function localBrokerUrl() {
  const host = (process.env.FLOS_MQTT_MIRROR_HOST || process.env.REACTOR_MQTT_MIRROR_HOST || "127.0.0.1").trim();
  const port = Number(process.env.FLOS_MQTT_MIRROR_PORT || process.env.REACTOR_MQTT_MIRROR_PORT || 1883) || 1883;
  return `mqtt://${host}:${port}`;
}

function configPath() {
  return path.join(path.dirname(deskMarkingPath()), "desk-ha-raw.json");
}

function shelvesPath() {
  return path.join(path.dirname(deskMarkingPath()), "desk-last-shelves.json");
}

let mirror = null;

export function bindDeskHaMirror(src) {
  mirror = src && typeof src === "object" ? src : null;
}

function mirrorEntries() {
  try {
    if (mirror?.map && typeof mirror.map.values === "function") return [...mirror.map.values()];
    const rows = mirror?.entries?.();
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function mirrorReady() {
  try {
    if (typeof mirror?.connected === "function" && mirror.connected() !== true) return false;
  } catch {
    return false;
  }
  return typeof mirror?.publish === "function";
}

function mirrorPublish(topic, payload, retain) {
  try {
    if (!mirrorReady()) return;
    mirror.publish(topic, payload, retain === true);
  } catch {
    /* ignore */
  }
}

function emptyCfg() {
  return { version: 1, enabled: false, host: "", port: 1883, user: "", password: "" };
}

export function readDeskHaConfig() {
  const file = configPath();
  if (!fs.existsSync(file)) return emptyCfg();
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!json || typeof json !== "object") return emptyCfg();
    return {
      ...emptyCfg(),
      enabled: json.enabled === true,
      host: String(json.host || "").trim(),
      port: Number(json.port) > 0 ? Number(json.port) : 1883,
      user: String(json.user || "").trim(),
      password: String(json.password || ""),
    };
  } catch {
    return emptyCfg();
  }
}

function writeDeskHaConfig(cfg) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

function fieldHaMqttHost(host) {
  const h = String(host || "").trim();
  if (h && !hostIsThisController(h)) return h;
  return String(process.env.FLOS_HA_MQTT_HOST || "100.105.69.95").trim() || "100.105.69.95";
}

function hostIsThisController(host) {
  const h = String(host || "").trim().toLowerCase();
  if (h === "127.0.0.1" || h === "localhost" || h === "::1") return true;
  try {
    for (const list of Object.values(os.networkInterfaces() || {})) {
      for (const n of list || []) {
        if (n && String(n.address || "") === String(host || "").trim()) return true;
      }
    }
  } catch {
    /* ignore */
  }
  return false;
}

function loadShelves() {
  let shelves = [];
  try {
    const json = JSON.parse(fs.readFileSync(shelvesPath(), "utf8"));
    shelves = Array.isArray(json?.shelves) ? json.shelves : [];
  } catch {
    shelves = [];
  }
  try {
    return applyMarksToShelves(shelves, readDeskMarking());
  } catch {
    return shelves;
  }
}

const state = {
  local: null,
  remote: null,
  running: false,
  localOk: false,
  remoteOk: false,
  forwarded: 0,
  tombstoned: 0,
  discovered: new Set(),
  driveKeys: new Set(),
  lastBri: new Map(),
  lastDaliBri: new Map(),
  daliGen: new Map(),
  daliHold: new Map(),
  daliWanted: new Map(),
  coverHold: new Map(),
  lastChannelOn: new Map(),
  keepIds: new Set(),
  keepTopics: new Set(),
  climateTopics: new Set(),
  ghosted: new Set(),
  entities: new Map(),
  pendingTombstone: new Set(),
  values: new Map(),
  lastError: "",
  lastAt: "",
  sidekick: null,
  sidekickOk: false,
  lastTc: new Map(),
  liveTimer: null,
};

function publicStatus() {
  const cfg = readDeskHaConfig();
  return {
    ok: true,
    enabled: cfg.enabled,
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    hasPassword: Boolean(cfg.password),
    running: state.running,
    localOk: state.localOk,
    remoteOk: state.remoteOk,
    forwarded: state.forwarded,
    tombstoned: state.tombstoned,
    discovered: state.discovered.size,
    lastError: state.lastError,
    lastAt: state.lastAt,
    haCmdOk: state.sidekickOk === true || state.remoteOk === true,
    mirrorTopics: Number(mirror?.topicCount?.() || 0) || 0,
    agentVersion: String(mirror?.version || ""),
    hint: state.discovered.size ? "" : loadHint(),
    entities: publicEntities(),
  };
}

function loadHint() {
  const keys = uniqueMirrorKeys();
  const poured = loadsFromRules().length;
  let led = 0;
  let mr = 0;
  for (const k of keys) {
    if (/led|ampled/i.test(k)) led += 1;
    else if (/mr6|mr12|mr3|mrm/i.test(k)) mr += 1;
  }
  return "правил " + poured + " · шина LED " + led + " · MR " + mr;
}

function entryDeviceKey(e) {
  const k = String(e?.deviceTopicKey || "").trim();
  if (k) return k.replace(/^\/devices\//, "").split("/")[0];
  const path = String(e?.topicPath || e?.id || "");
  const m = /\/devices\/([^/]+)/i.exec(path);
  return m ? m[1] : "";
}

function uniqueMirrorKeys() {
  const keys = new Set();
  try {
    if (typeof mirror?.deviceKeys === "function") {
      for (const k of mirror.deviceKeys() || []) {
        if (k) keys.add(String(k));
      }
    }
    if (mirror?.map && typeof mirror.map.keys === "function") {
      for (const path of mirror.map.keys()) {
        const m = /devices\/([^/]+)/i.exec(String(path || ""));
        if (m) keys.add(m[1]);
      }
    }
  } catch {
    /* ignore */
  }
  for (const e of mirrorEntries()) {
    const key = entryDeviceKey(e);
    if (key) keys.add(key);
  }
  return keys;
}

function loadsFromRules() {
  const dir = (
    process.env.FLOS_WB_RULES_DEPLOY_DIR ||
    process.env.REACTOR_WB_RULES_DEPLOY_DIR ||
    "/etc/wb-rules"
  ).trim();
  let core = "";
  let rules = "";
  try {
    core = fs.readFileSync(path.join(dir, "00_core.js"), "utf8");
  } catch {
    core = "";
  }
  try {
    rules = fs.readFileSync(path.join(dir, "40_rules_user.js"), "utf8");
  } catch {
    rules = "";
  }
  const titled = new Map();
  for (const row of deskHaLights(core, rules)) {
    titled.set(row.deviceTopicKey + "\0" + row.controlId, row.title);
  }
  return deskHaPouredLoads(core).map((row) => ({
    ...row,
    title: titled.get(row.deviceTopicKey + "\0" + row.controlId) || "",
  }));
}

function publicEntities() {
  return [...state.entities.values()].sort((a, b) => a.uniqueId.localeCompare(b.uniqueId));
}

function tcKey(gateway, channelId) {
  return String(gateway || "") + "\0" + String(channelId || "");
}

async function driveHaDaliGroup(gateway, channelId, pct) {
  const parsed = parseDaliChannelId(channelId);
  if (parsed?.kind !== "group") return { ok: false, error: "need_group" };
  const busId = await resolveDaliBusId(gateway, parsed.bus);
  const cmds = daliGroupLevelCommands(parsed.group, pct);
  const sent = await daliSendCommands(busId, cmds, 8_000);
  state.lastError = sent && sent.ok === false ? String(sent.error || "dali_rpc") : "";
  return { ok: sent?.ok !== false, busId, cmds };
}

async function driveHaDaliTemp(gateway, channelId, mired) {
  const parsed = parseDaliChannelId(channelId);
  if (parsed?.kind !== "group") return { ok: false, error: "need_group" };
  const busId = await resolveDaliBusId(gateway, parsed.bus);
  const cmds = daliGroupTempCommands(parsed.group, mired);
  const sent = await daliSendCommands(busId, cmds, 8_000);
  state.lastError = sent && sent.ok === false ? String(sent.error || "dali_tc") : "";
  return { ok: sent?.ok !== false, busId, cmds };
}

function publishHaDaliState(gateway, channelId, pct, mired) {
  const topics = haDaliTopics(gateway, channelId);
  const key = tcKey(gateway, channelId);
  if (mired != null && Number.isFinite(Number(mired))) state.lastTc.set(key, Number(mired));
  const n = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const on = n > 0 ? "ON" : "OFF";
  state.values.set(topics.state, on);
  state.values.set(topics.brightness, String(n > 0 ? n : 0));
  pub(state.remote || state.local, topics.state, on, true);
  pub(state.remote || state.local, topics.brightness, String(n > 0 ? n : 0), true);
}

function daliBriKey(gateway, channelId) {
  return String(gateway || "") + "\0" + String(channelId || "");
}

function nativeWantedStateTopic(gateway, channelId) {
  const mqttId = daliMqttFromChannel(gateway, channelId);
  return mqttId ? `/devices/${mqttId}/controls/wanted_level` : "";
}

function publishNativeDaliWanted(gateway, channelId, n) {
  const t = nativeWantedStateTopic(gateway, channelId);
  if (!t) return;
  publishToHaBroker(t, String(Math.max(0, Math.round(Number(n) || 0))), true);
}

function rememberHaDaliPct(gateway, channelId, pct) {
  const n = Number(pct);
  if (Number.isFinite(n) && n > 0) state.lastDaliBri.set(daliBriKey(gateway, channelId), n);
  publishHaDaliState(gateway, channelId, pct);
  publishNativeDaliWanted(gateway, channelId, Number.isFinite(n) ? n : 0);
}

function bumpDaliGen(gateway, channelId) {
  const key = daliBriKey(gateway, channelId);
  const n = (Number(state.daliGen.get(key)) || 0) + 1;
  state.daliGen.set(key, n);
  return n;
}

function daliGenLive(gateway, channelId, gen) {
  return state.daliGen.get(daliBriKey(gateway, channelId)) === gen;
}

function queueHaDaliDrive(gateway, channelId, pct, opts = {}) {
  const n = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const key = daliBriKey(gateway, channelId);
  const hold = state.daliHold.get(key);
  if (
    opts.writeMqtt !== false &&
    Number(state.daliWanted.get(key)) === n &&
    hold &&
    Date.now() < Number(hold.until)
  ) {
    return;
  }
  const gen = bumpDaliGen(gateway, channelId);
  state.daliWanted.set(key, n);
  state.daliHold.set(key, { pct: n, until: Date.now() + 12000 });
  rememberHaDaliPct(gateway, channelId, n);
  if (opts.writeMqtt !== false) {
    const mqttId = daliMqttFromChannel(gateway, channelId);
    if (mqttId) {
      noteFlRtPhysHold(mqttId, "wanted_level", n, 12000);
      publishLoadLevel(`${mqttId}/wanted_level`, n, (topic, payload) => {
        pubBus(topic, payload, false);
      });
    }
    const w = haDaliWantedCommand(gateway, channelId, n);
    if (w) pubBus(w.topic, w.payload, false);
  }
  setTimeout(() => {
    if (Number(state.daliWanted.get(key)) !== n) return;
    publishHaDaliState(gateway, channelId, n);
  }, 400);
  if (opts.rpc !== true) return;
  void driveHaDaliGroup(gateway, channelId, n).then((r) => {
    if (!daliGenLive(gateway, channelId, gen)) return;
    if (r && r.ok === false) state.lastError = String(r.error || "dali_dapc");
    else publishHaDaliState(gateway, channelId, n);
  }).catch((e) => {
    state.lastError = String(e?.message || e || "dali_dapc");
  });
}

function queueHaDaliTemp(gateway, channelId, mired) {
  const topics = haDaliTopics(gateway, channelId);
  const on = String(state.values.get(topics.state) || "").toUpperCase() === "ON";
  const last = Number(state.lastDaliBri.get(daliBriKey(gateway, channelId)));
  const pct = on && last > 0 ? last : 0;
  if (pct <= 0) {
    state.lastTc.set(tcKey(gateway, channelId), Number(mired));
    return;
  }
  const gen = bumpDaliGen(gateway, channelId);
  publishHaDaliState(gateway, channelId, pct, mired);
  void driveHaDaliTemp(gateway, channelId, mired).then((r) => {
    if (!daliGenLive(gateway, channelId, gen)) return;
    if (r && r.ok === false) state.lastError = String(r.error || "dali_tc");
    else publishHaDaliState(gateway, channelId, pct, mired);
  }).catch((e) => {
    state.lastError = String(e?.message || e || "dali_tc");
  });
}

function runHaDaliJsonCommand(gateway, channelId, cmd, opts) {
  if (cmd.pct != null) queueHaDaliDrive(gateway, channelId, cmd.pct, opts);
  else if (cmd.restore) {
    const last = Number(state.lastDaliBri.get(daliBriKey(gateway, channelId)));
    queueHaDaliDrive(gateway, channelId, last > 0 ? last : 40, opts);
  }
  if (cmd.mired != null && cmd.pct !== 0) queueHaDaliTemp(gateway, channelId, cmd.mired);
}

/** Стол задимировал группу — HA не должна висеть «Неизвестно». */
export function syncHaDaliState(gateway, channelId, pct, mired) {
  const parsed = parseDaliChannelId(channelId);
  if (parsed?.kind !== "group") return false;
  if (mired != null && Number.isFinite(Number(mired))) state.lastTc.set(tcKey(gateway, parsed.channelId), Number(mired));
  queueHaDaliDrive(gateway, parsed.channelId, pct, { writeMqtt: false, rpc: false });
  return true;
}

function applyHaDaliCommand(parsed, payload, opts = {}) {
  const t = haDaliGroupTarget(parsed?.deviceTopicKey, parsed?.controlId);
  if (!t) return false;
  if (t.controlId === "wanted_colour_temperature") {
    const mired = Number(String(payload || "").trim());
    if (Number.isFinite(mired) && mired > 0) queueHaDaliTemp(t.gateway, t.channelId, mired);
    return true;
  }
  const cmd = haDaliCommandFromPayload(payload);
  let pct = cmd.pct;
  if (pct == null && cmd.restore) {
    const last = Number(state.lastDaliBri.get(daliBriKey(t.gateway, t.channelId)));
    pct = last > 0 ? last : 40;
  }
  const key = daliBriKey(t.gateway, t.channelId);
  const fromHa = opts.writeMqtt === true;
  if (!fromHa && pct != null && haDaliEchoIgnored(state.daliHold.get(key), pct)) {
    return true;
  }
  const want = Number(state.daliWanted.get(key));
  if (!fromHa && Number.isFinite(want) && pct != null && pct === 0 && want > 0) {
    return true;
  }
  runHaDaliJsonCommand(t.gateway, t.channelId, cmd, {
    writeMqtt: fromHa,
    rpc: false,
  });
  return true;
}

export function onDeskHaDaliCommand(topic, buf, packet) {
  const parsed = parseHaDaliCommand(topic);
  if (!parsed) return false;
  const raw = buf ? buf.toString("utf8") : "";
  if (packet && packet.retain === true && !raw.trim()) return true;
  const cmd = haDaliCommandFromPayload(raw);
  console.log("[desk-ha] dali set", parsed.gateway, parsed.channelId, raw.slice(0, 80));
  runHaDaliJsonCommand(parsed.gateway, parsed.channelId, cmd, { writeMqtt: true, rpc: false });
  return true;
}

export function onDeskHaCoverCommand(topic, buf, packet) {
  const parsed = parseHaCoverCommand(topic);
  if (!parsed) return false;
  const cmd = String(buf ? buf.toString("utf8") : "").trim().toUpperCase();
  if (packet && packet.retain === true && !cmd) return true;
  console.log("[desk-ha] cover set", parsed.deviceTopicKey, parsed.n, cmd);
  let family = "Curtain";
  for (const e of state.entities.values()) {
    if (e.deviceTopicKey === parsed.deviceTopicKey && /^Actuator/i.test(String(e.controlId || ""))) family = "Actuator";
  }
  const n = parsed.n;
  const dirCtl = `${family} ${n} ${cmd === "CLOSE" ? "Close" : "Open"}`;
  applyNativeCoverCommand({ deviceTopicKey: parsed.deviceTopicKey, controlId: dirCtl }, cmd);
  const st = haCoverTopics(parsed.deviceTopicKey, n).state;
  if (cmd === "OPEN") pub(state.local, st, "open", true);
  else if (cmd === "CLOSE") pub(state.local, st, "closed", true);
  else if (cmd === "STOP") pub(state.local, st, "stopped", true);
  return true;
}

function coverHoldKey(deviceTopicKey, family, n) {
  return String(deviceTopicKey || "") + "\0" + String(family || "") + "\0" + String(n || "");
}

/** Native WB cover: payload 1 starts travel; HA timeout 0 must not abort it. */
function applyNativeCoverCommand(parsed, text) {
  const pair = haRawCurtainPair(parsed?.controlId);
  if (!pair) return false;
  const cmd = String(text || "").trim().toUpperCase();
  const key = coverHoldKey(parsed.deviceTopicKey, pair.family, pair.n);
  const drive = haCoverDriveTopics(parsed.deviceTopicKey, pair.n, pair.family);
  const openT = drive.open;
  const closeT = drive.close;
  const hold = state.coverHold.get(key);
  if ((cmd === "0" || cmd === "OFF" || cmd === "FALSE") && hold && Date.now() < Number(hold.until) && hold.dir) {
    return true;
  }
  if (cmd === "STOP") {
    state.coverHold.delete(key);
    pubBus(openT, "0", false);
    pubBus(closeT, "0", false);
    if (drive.kOpen) pubBus(drive.kOpen, "0", false);
    if (drive.kClose) pubBus(drive.kClose, "0", false);
    return true;
  }
  const pulse = cmd === "1" || cmd === "ON" || cmd === "TRUE";
  const open = cmd === "OPEN" || ((pair.dir === "open" || !pair.dir) && pulse);
  const close = cmd === "CLOSE" || (pair.dir === "close" && pulse);
  if (!open && !close) return false;
  const dir = open ? "open" : "close";
  if (hold && hold.dir === dir && Date.now() < Number(hold.until)) return true;
  state.coverHold.set(key, { dir, until: Date.now() + 25000 });
  if (open) {
    pubBus(openT, "1", false);
    pubBus(closeT, "0", false);
    if (drive.kOpen) pubBus(drive.kOpen, "1", false);
    if (drive.kClose) pubBus(drive.kClose, "0", false);
  } else {
    pubBus(closeT, "1", false);
    pubBus(openT, "0", false);
    if (drive.kClose) pubBus(drive.kClose, "1", false);
    if (drive.kOpen) pubBus(drive.kOpen, "0", false);
  }
  console.log(
    "[desk-ha] cover bus",
    parsed.deviceTopicKey,
    open ? `Curtain ${pair.n} Open` : `Curtain ${pair.n} Close`,
    drive.via ? (open ? drive.via.open : drive.via.close) : "",
    "1",
  );
  return true;
}

export function onDeskHaDiscovery(topic, buf) {
  if (!state.running) return;
  const text = buf ? buf.toString("utf8") : "";
  if (!shouldTombstoneHaDiscovery(topic, text, state.keepTopics)) return;
  if (!state.discovered.size) {
    state.pendingTombstone.add(String(topic));
    return;
  }
  pub(state.remote || state.local, String(topic), "", true);
  state.tombstoned += 1;
}

function rememberEntity(row) {
  if (!row) return;
  state.entities.set(row.uniqueId, {
    uniqueId: row.uniqueId,
    kind: row.kind,
    deviceTopicKey: row.deviceTopicKey,
    controlId: row.controlId,
    gateway: row.gateway || "",
    channelId: row.channelId || "",
    name: row.payload?.name || row.controlId,
    hardware: row.hardware || row.payload?.name || row.uniqueId,
    named: row.named === true,
  });
}

function publishClient(client, topic, payload, retain) {
  if (!client || typeof client.publish !== "function") return;
  try {
    client.publish(topic, payload, { qos: 1, retain: retain === true }, () => {});
  } catch {
    /* ignore */
  }
}

function pubHa(topic, payload, retain) {
  const here = hostIsThisController(readDeskHaConfig().host);
  for (const v of haMqttTopicVariants(topic)) {
    if (here) mirrorPublish(v, payload, retain);
    publishClient(state.remote, v, payload, retain);
    if (state.sidekick && state.sidekick !== state.remote) publishClient(state.sidekick, v, payload, retain);
  }
}

function pubBus(topic, payload, retain) {
  const t = String(topic || "");
  mirrorPublish(t, payload, retain);
  if (state.local) publishClient(state.local, t, payload, retain);
}

/** Плитки HA (wb_mr6cu / wb_dali) живут на брокере mini-PC — state и /on туда и обратно. */
function publishToHaBroker(topic, payload, retain) {
  const t = String(topic || "");
  if (!t) return;
  const clients = [...new Set([state.remote, state.sidekick].filter(Boolean))];
  if (!clients.length) return;
  for (const v of haMqttTopicVariants(t)) {
    for (const c of clients) publishClient(c, v, payload, retain);
  }
}

function pub(client, topic, payload, retain) {
  if (haFanoutTopic(topic)) {
    pubHa(topic, payload, retain);
    return;
  }
  if (client && (client === state.remote || client === state.sidekick)) {
    publishToHaBroker(topic, payload, retain);
    return;
  }
  pubBus(topic, payload, retain);
}

function legacyHaUniqueIds(deviceTopicKey, controlId) {
  const slug = `${deviceTopicKey}_${controlId}`.replace(/\W+/g, "_").toLowerCase();
  return [`flos_led_${slug}`, `flos_raw_${slug}`];
}

function tombstoneUniqueId(uniqueId) {
  const id = String(uniqueId || "");
  if (!id || /^flos_dali_/.test(id)) return;
  const client = state.remote || state.local;
  for (const kind of ["light", "switch", "cover", "binary_sensor", "climate"]) {
    pub(client, `homeassistant/${kind}/${id}/config`, "", true);
  }
  state.discovered.delete(id);
  state.entities.delete(id);
}

function tombstoneGhosts(deviceTopicKey, controlId, force) {
  for (const topic of ghostHaDiscoveryTopics(deviceTopicKey, controlId)) {
    const t = topic.replace(/^\/+/, "");
    if (state.keepTopics.has(t)) continue;
    if (!force && state.ghosted.has(t)) continue;
    state.ghosted.add(t);
    pub(state.remote || state.local, topic, "", true);
  }
  if (force) tombstoneUniqueId(haRawUniqueId(deviceTopicKey, controlId));
  for (const uid of legacyHaUniqueIds(deviceTopicKey, controlId)) tombstoneUniqueId(uid);
}

function publishDiscovery(row) {
  if (!row || !state.remote) return;
  if (row.gateway && row.channelId) {
    for (const uid of legacyHaDaliUniqueIds(row.gateway, row.channelId)) {
      if (uid !== row.uniqueId) tombstoneUniqueId(uid);
    }
  }
  if (!state.discovered.has(row.uniqueId)) tombstoneGhosts(row.deviceTopicKey, row.controlId);
  const first = state.discovered.size === 0;
  pub(state.remote, row.topic, JSON.stringify(row.payload), true);
  state.discovered.add(row.uniqueId);
  rememberEntity(row);
  if (first) flushTombstones();
}

function offerDiscovery(parsed) {
  if (!parsed || parsed.isCommand) return null;
  if (!isHaRawLoadControl(parsed.deviceTopicKey, parsed.controlId, state.driveKeys.has(parsed.deviceTopicKey))) {
    return null;
  }
  const row = buildHaRawDiscovery(parsed.deviceTopicKey, parsed.controlId);
  if (!row) return null;
  if (!state.discovered.has(row.uniqueId)) {
    publishDiscovery(row);
    echoRetained(row);
    state.lastAt = new Date().toISOString();
  }
  return row;
}

function echoRetained(row) {
  const client = state.remote || state.local;
  if (!client || !row?.payload) return;
  const flos = /^\/?flos\//.test(String(row.payload.state_topic || ""));
  if (hostIsThisController(readDeskHaConfig().host) && !flos) return;
  const st =
    state.values.get(row.payload.state_topic) ??
    haMqttTopicVariants(row.payload.state_topic).map((t) => state.values.get(t)).find((v) => v != null && v !== "");
  if (st != null && st !== "") pub(client, row.payload.state_topic, st, true);
  else if (flos && row.kind === "dim") pub(client, row.payload.state_topic, "OFF", true);
  else if (row.kind !== "dim" && row.kind !== "drive") pub(client, row.payload.state_topic, "0", true);
  const bt = row.payload.brightness_state_topic;
  if (bt) {
    const bv = state.values.get(bt);
    const n = Number(bv);
    if (Number.isFinite(n) && n > 0) pub(client, bt, String(n), true);
  }
}

function seedValuesFromShelves() {
  for (const s of loadShelves()) {
    for (const ch of Array.isArray(s?.channels) ? s.channels : []) {
      if (ch?.lastValue == null || ch.lastValue === "") continue;
      const t = `/devices/${s.deviceTopicKey}/controls/${ch.controlId}`;
      if (!state.values.has(t)) state.values.set(t, String(ch.lastValue));
      const dali = haDaliGroupTarget(s.deviceTopicKey, ch.controlId);
      if (dali) {
        const st = haDaliTopics(dali.gateway, dali.channelId).state;
        const n = Number(ch.lastValue) || 0;
        if (!state.values.has(st)) state.values.set(st, n > 0 ? "ON" : "OFF");
        const bri = haDaliTopics(dali.gateway, dali.channelId).brightness;
        if (n > 0 && bri && !state.values.has(bri)) state.values.set(bri, String(n));
      }
    }
  }
}

function flushTombstones() {
  if (!state.discovered.size) return;
  const client = state.remote || state.local;
  for (const topic of state.pendingTombstone) pub(client, topic, "", true);
  state.tombstoned += state.pendingTombstone.size;
  state.pendingTombstone.clear();
}

function refreshDriveKeys() {
  const keys = new Set();
  for (const e of mirrorEntries()) {
    const key = entryDeviceKey(e);
    if (haRawIsDriveControl(e?.controlId) && key) keys.add(key);
    if (haRawIsCurtainModule(key)) keys.add(key);
  }
  for (const key of uniqueMirrorKeys()) {
    if (haRawIsCurtainModule(key)) keys.add(key);
  }
  for (const s of loadShelves()) {
    if (haRawIsCurtainModule(s?.deviceTopicKey)) keys.add(s.deviceTopicKey);
  }
  state.driveKeys = keys;
  return keys;
}

function tombstoneSlavedRelays(driveKeys) {
  for (const key of driveKeys) {
    for (let i = 1; i <= 12; i += 1) {
      tombstoneGhosts(key, `K${i}`, true);
    }
  }
}

function climateCoilKeys() {
  const s = new Set();
  for (const sol of listDeskSolutions()) {
    if (!DESK_CLIMATE_IDS.has(String(sol?.solutionId || ""))) continue;
    for (const t of sol.targets || []) {
      const d = liveDeskDeviceKey(t?.deviceTopicKey);
      const c = String(t?.controlId || "").trim();
      if (d && c) s.add(d + "\0" + c);
    }
  }
  return s;
}

function allLoadRows() {
  const driveKeys = refreshDriveKeys();
  const climateCoils = climateCoilKeys();
  const byId = new Map();
  const add = (deviceTopicKey, controlId, title) => {
    if (climateCoils.has(String(deviceTopicKey || "") + "\0" + String(controlId || ""))) return;
    if (haDaliGroupTarget(deviceTopicKey, controlId) && !haDaliHaTitle(title)) return;
    if (haRawIsSlavedRelay(controlId, driveKeys.has(deviceTopicKey), deviceTopicKey)) return;
    const row = buildHaRawDiscovery(deviceTopicKey, controlId, title);
    if (!row) return;
    const prev = byId.get(row.uniqueId);
    if (prev && prev.named) return;
    byId.set(row.uniqueId, {
      ...row,
      hardware: row.hardware || row.payload.name,
      named: Boolean(String(title || "").trim()),
    });
  };
  const bankKeys = new Set();
  for (const row of loadsFromRules()) {
    add(row.deviceTopicKey, row.controlId, row.title);
    if (row.deviceTopicKey) bankKeys.add(row.deviceTopicKey);
  }
  for (const s of loadShelves()) {
    if (s?.deviceTopicKey) bankKeys.add(s.deviceTopicKey);
    for (const ch of Array.isArray(s?.channels) ? s.channels : []) {
      add(s.deviceTopicKey, ch.controlId, ch.name || ch.title || "");
    }
  }
  const keys = uniqueMirrorKeys();
  for (const key of keys) bankKeys.add(key);
  for (const e of mirrorEntries()) {
    const key = entryDeviceKey(e);
    const controlId = haRawCanonicalControl(e?.controlId);
    if (e?.lastValue != null && e.lastValue !== "" && key && controlId) {
      state.values.set(`/devices/${key}/controls/${controlId}`, String(e.lastValue));
    }
    add(key, controlId, "");
  }
  for (const key of bankKeys) {
    const ids = haRawIsCurtainModule(key) ? haRawCurtainIds(key) : expectedDeskOutputIds(key);
    for (const id of ids) add(key, id, "");
  }
  return [...byId.values()];
}

function tombstoneDroppedDali() {
  const gws = new Set();
  for (const s of loadShelves()) {
    const gw = String(s?.deviceTopicKey || "");
    if (/^wb-dali_/i.test(gw)) gws.add(gw);
  }
  const named = new Set(haNamedDaliFromShelves(loadShelves()).map((r) => r.uniqueId));
  for (const uid of haDroppedDaliUniqueIds([...gws], state.keepIds)) {
    if (named.has(uid) || state.keepIds.has(uid)) continue;
    tombstoneUniqueId(uid);
  }
  for (const gw of gws) {
    for (let bus = 1; bus <= 3; bus += 1) {
      for (let g = 0; g <= 15; g += 1) {
        const cid = `bus_${bus}_g${g}`;
        if (state.keepIds.has(haDaliUniqueId(gw, cid)) || named.has(haDaliUniqueId(gw, cid))) continue;
        for (const id of legacyHaDaliUniqueIds(gw, cid)) tombstoneUniqueId(id);
      }
    }
  }
}

function climateRows() {
  const out = [];
  for (const sol of listDeskSolutions()) {
    const row = buildHaClimateDiscovery(sol);
    if (row) out.push(row);
  }
  return out;
}

function rememberClimateTopics(rows) {
  state.climateTopics = new Set();
  for (const row of rows) {
    if (row.kind !== "heat") continue;
    if (row.currentTopic) state.climateTopics.add(row.currentTopic);
    if (row.setpointTopic) state.climateTopics.add(row.setpointTopic);
    if (row.modeTopic) state.climateTopics.add(row.modeTopic);
  }
}

function echoClimate(row) {
  if (row?.kind !== "heat") return;
  const client = state.remote || state.local;
  if (!client) return;
  for (const t of [row.currentTopic, row.setpointTopic, row.modeTopic]) {
    if (!t) continue;
    const v = state.values.get(t);
    if (v != null && v !== "") pub(client, t, v, true);
  }
}

function maybeForwardClimate(parsed, text) {
  if (!parsed || parsed.isCommand) return;
  if (!state.climateTopics.has(parsed.stateTopic)) return;
  if (state.remote && state.remote !== state.local) pub(state.remote, parsed.stateTopic, text, true);
}

function discoverAll() {
  seedValuesFromShelves();
  const named = haNamedDaliFromShelves(loadShelves());
  const byId = new Map();
  for (const row of named.concat(allLoadRows()).concat(climateRows())) {
    const prev = byId.get(row.uniqueId);
    if (prev && prev.named && !row.named) continue;
    byId.set(row.uniqueId, row);
  }
  const rows = [...byId.values()];
  rememberClimateTopics(rows);
  state.keepIds = new Set(rows.map((r) => r.uniqueId));
  state.keepTopics = new Set(rows.map((r) => String(r.topic || "").replace(/^\/+/, "")));
  tombstoneSlavedRelays(state.driveKeys);
  tombstoneDroppedDali();
  if (!rows.length) return false;
  for (const row of rows) {
    publishDiscovery(row);
    echoRetained(row);
    echoClimate(row);
  }
  flushTombstones();
  return true;
}

function scheduleDiscover() {
  let tries = 0;
  const tick = () => {
    if (!state.running) return;
    discoverAll();
    tries += 1;
    if (tries < 4) setTimeout(tick, 2500);
  };
  setTimeout(tick, 200);
}

function assistLedCommand(parsed, payload) {
  const briId = haRawBrightnessControl(parsed.deviceTopicKey, parsed.controlId);
  if (!briId) return;
  const raw = String(payload || "").trim();
  const off = raw === "0" || /^off|false$/i.test(raw);
  const on = raw === "1" || raw === "100" || /^on|true$/i.test(raw);
  if (off || !on) return;
  state.lastChannelOn.set(parsed.stateTopic, Date.now());
  const briTopic = `/devices/${parsed.deviceTopicKey}/controls/${briId}`;
  const cur = Number(state.values.get(briTopic));
  if (Number.isFinite(cur) && cur > 0) return;
  pub(state.local, `${briTopic}/on`, "100", false);
}

function assistBrightnessZero(parsed, payload) {
  if (!/brightness/i.test(parsed.controlId)) return;
  const n = Number(String(payload || "").trim());
  if (Number.isFinite(n) && n > 0) {
    state.lastBri.set(parsed.stateTopic, String(n));
    return;
  }
  if (n !== 0) return;
  const chId = parsed.controlId.replace(/\s*Brightness\s*$/i, "").trim();
  const chTopic = `/devices/${parsed.deviceTopicKey}/controls/${chId}`;
  const turnedOnAt = state.lastChannelOn.get(chTopic) || 0;
  if (Date.now() - turnedOnAt > 2500) return;
  const restore = state.lastBri.get(parsed.stateTopic) || "100";
  if (restore === "0") return;
  pub(state.local, `${parsed.stateTopic}/on`, restore, false);
}

export function onDeskHaBusTraffic(topic, buf) {
  const parsed = parseHaRawTopic(topic);
  const textEarly = buf ? buf.toString("utf8") : "";
  if (parsed?.isCommand && applyHaDaliCommand(parsed, textEarly)) return;
  if (!state.running) return;
  if (!parsed) return;
  if (haRawIsSlavedRelay(parsed.controlId, state.driveKeys.has(parsed.deviceTopicKey), parsed.deviceTopicKey)) {
    tombstoneGhosts(parsed.deviceTopicKey, parsed.controlId, true);
    return;
  }
  const text = buf ? buf.toString("utf8") : "";
  const pair = haRawCurtainPair(parsed.controlId);
  if (pair && !parsed.isCommand) {
    const hold = state.coverHold.get(coverHoldKey(parsed.deviceTopicKey, pair.family, pair.n));
    if (hold && Date.now() < Number(hold.until) && String(text) === "0" && pair.dir === hold.dir) {
      publishToHaBroker(parsed.stateTopic, "1", true);
      return;
    }
    publishToHaBroker(parsed.stateTopic, text, true);
    return;
  }
  if (!parsed.isCommand) {
    state.values.set(parsed.stateTopic, text);
    const virtDali = haDaliFromVirtCell(parsed.deviceTopicKey, parsed.controlId);
    if (virtDali) {
      if (virtDali.field === "bri") {
        const n = Number(text);
        if (Number.isFinite(n)) rememberHaDaliPct(virtDali.gateway, virtDali.channelId, n);
      } else if (virtDali.field === "switch") {
        const on = text === "1" || /^true|on$/i.test(String(text));
        if (!on) rememberHaDaliPct(virtDali.gateway, virtDali.channelId, 0);
        else {
          const last = Number(state.lastDaliBri.get(daliBriKey(virtDali.gateway, virtDali.channelId)));
          rememberHaDaliPct(virtDali.gateway, virtDali.channelId, last > 0 ? last : 100);
        }
      }
      return;
    }
    const dali = haDaliGroupTarget(parsed.deviceTopicKey, parsed.controlId);
    if (dali?.controlId === "wanted_level") {
      const n = Number(text);
      const key = daliBriKey(dali.gateway, dali.channelId);
      const want = Number(state.daliWanted.get(key));
      if (Number.isFinite(want) && ((want > 0 && n === 0) || (want === 0 && n > 0))) {
        publishHaDaliState(dali.gateway, dali.channelId, want);
        if (want === 0) publishNativeDaliWanted(dali.gateway, dali.channelId, 0);
      } else if (
        Number.isFinite(n) &&
        !haDaliEchoIgnored(state.daliHold.get(key), n)
      ) {
        rememberHaDaliPct(dali.gateway, dali.channelId, n);
      }
    }
    if (/brightness/i.test(parsed.controlId)) {
      const n = Number(text);
      if (Number.isFinite(n) && n > 0) state.lastBri.set(parsed.stateTopic, String(n));
    }
    maybeForwardClimate(parsed, text);
    return;
  }
  if (applyHaDaliCommand(parsed, text)) return;
  assistLedCommand(parsed, text);
  assistBrightnessZero(parsed, text);
}

function onBrokerMessage(topic, buf) {
  const text = buf.toString("utf8");
  const parsed = parseHaRawTopic(topic);
  if (parsed && !parsed.isCommand) {
    state.values.set(parsed.stateTopic, text);
    if (/brightness/i.test(parsed.controlId)) {
      const n = Number(text);
      if (Number.isFinite(n) && n > 0) state.lastBri.set(parsed.stateTopic, String(n));
    }
    maybeForwardClimate(parsed, text);
  }
  if (shouldTombstoneHaDiscovery(topic, text, state.keepTopics)) {
    if (state.discovered.size) {
      pub(state.remote || state.local, topic, "", true);
      state.tombstoned += 1;
    } else {
      state.pendingTombstone.add(topic);
    }
    return;
  }
  if (parsed?.isCommand) {
    if (applyNativeCoverCommand(parsed, text)) return;
    if (applyHaDaliCommand(parsed, text)) return;
    assistLedCommand(parsed, text);
    assistBrightnessZero(parsed, text);
    if (state.remote && state.remote !== state.local) onRemoteMessage(topic, buf);
    return;
  }
  if (parsed && state.remote && state.remote !== state.local) {
    if (!haDaliGroupTarget(parsed.deviceTopicKey, parsed.controlId)) {
      publishToHaBroker(parsed.stateTopic, text, true);
      state.forwarded += 1;
      state.lastAt = new Date().toISOString();
    }
  }
  offerDiscovery(parsed);
}

function subscribeHaCommandTopics(client) {
  if (!client || typeof client.subscribe !== "function") return;
  for (const t of [
    "/flos/#",
    "flos/#",
    "flos/dali/+/+/set",
    "/flos/dali/+/+/set",
    "flos/cover/+/+/set",
    "/flos/cover/+/+/set",
  ]) {
    client.subscribe(t, { qos: 0 }, () => {});
  }
}

function onRemoteMessage(topic, buf, packet) {
  if (onDeskHaCoverCommand(topic, buf, packet)) return;
  if (onDeskHaDaliCommand(topic, buf, packet)) return;
  const parsed = parseHaRawTopic(topic);
  if (!parsed || !parsed.isCommand) return;
  const text = buf ? buf.toString("utf8") : "";
  if (applyNativeCoverCommand(parsed, text)) return;
  if (applyHaDaliCommand(parsed, text, { writeMqtt: true })) return;
  pubBus(parsed.commandTopic, text, false);
}

function endClient(c) {
  if (!c) return;
  try {
    c.removeAllListeners();
    c.end(true);
  } catch {
    /* ignore */
  }
}

function pulseNamedDaliState() {
  for (const e of state.entities.values()) {
    if (!e.gateway || !e.channelId) continue;
    const want = Number(state.daliWanted.get(daliBriKey(e.gateway, e.channelId)));
    if (Number.isFinite(want)) {
      publishHaDaliState(e.gateway, e.channelId, want);
      publishNativeDaliWanted(e.gateway, e.channelId, want);
      continue;
    }
    const st = haDaliTopics(e.gateway, e.channelId).state;
    const body = state.values.get(st);
    if (body == null || body === "") continue;
    pub(state.remote || state.local, st, body, true);
  }
}

function startDaliStatePulse() {
  if (state.liveTimer) clearInterval(state.liveTimer);
  state.liveTimer = setInterval(() => {
    if (state.running) pulseNamedDaliState();
  }, 20000);
}

export function stopDeskHaBridge() {
  state.running = false;
  state.localOk = false;
  state.remoteOk = false;
  state.sidekickOk = false;
  if (state.liveTimer) {
    clearInterval(state.liveTimer);
    state.liveTimer = null;
  }
  const remote = state.remote;
  const local = state.local;
  if (remote && remote !== local) endClient(remote);
  endClient(local);
  endClient(state.sidekick);
  state.local = null;
  state.remote = null;
  state.sidekick = null;
}

function startHaDaliSidekick(alreadyHost) {
  const host = fieldHaMqttHost("");
  if (alreadyHost && String(alreadyHost).trim() === host) return;
  endClient(state.sidekick);
  state.sidekickOk = false;
  const c = mqtt.connect(`mqtt://${host}:1883`, {
    clientId: `flos-ha-dali-${process.pid}`,
    reconnectPeriod: 4000,
    connectTimeout: 8000,
    protocolVersion: 4,
  });
  state.sidekick = c;
  c.on("connect", () => {
    state.sidekickOk = true;
    subscribeHaCommandTopics(c);
    for (const row of haNamedDaliFromShelves(loadShelves())) {
      publishDiscovery(row);
      echoRetained(row);
    }
    pulseNamedDaliState();
  });
  c.on("offline", () => {
    state.sidekickOk = false;
  });
  c.on("error", (err) => {
    state.lastError = String(err?.message || err || "ha_dali_mqtt");
  });
  c.on("message", (topic, buf, packet) => {
    onRemoteMessage(topic, buf, packet);
  });
}

function connectLocalViaMirror() {
  stopDeskHaBridge();
  state.running = true;
  state.lastError = "";
  state.tombstoned = 0;
  state.discovered.clear();
  state.driveKeys.clear();
  state.entities.clear();
  state.keepIds.clear();
  state.keepTopics.clear();
  state.ghosted.clear();
  state.pendingTombstone.clear();
  state.values.clear();
  state.lastBri.clear();
  state.lastChannelOn.clear();
  const stub = {
    publish(topic, payload, opts, cb) {
      mirrorPublish(topic, payload, opts && opts.retain === true);
      if (typeof cb === "function") cb();
    },
    subscribe() {},
    end() {},
    removeAllListeners() {},
    on() {},
  };
  state.local = stub;
  state.remote = stub;
  state.localOk = true;
  state.remoteOk = true;
  const wait = (n) => {
    if (!state.running) return;
    if (mirrorReady() || n >= 40) {
      discoverAll();
      scheduleDiscover();
      return;
    }
    setTimeout(() => wait(n + 1), 400);
  };
  wait(0);
  startHaDaliSidekick();
  startDaliStatePulse();
}

function connectPair(cfg) {
  if (hostIsThisController(cfg.host)) {
    connectLocalViaMirror();
    return;
  }
  stopDeskHaBridge();
  state.running = true;
  state.lastError = "";
  state.tombstoned = 0;
  state.discovered.clear();
  state.driveKeys.clear();
  state.entities.clear();
  state.keepIds.clear();
  state.keepTopics.clear();
  state.ghosted.clear();
  state.pendingTombstone.clear();
  state.values.clear();
  state.lastBri.clear();
  state.lastChannelOn.clear();
  const local = mqtt.connect(localBrokerUrl(), {
    clientId: `flos-ha-local-${process.pid}`,
    reconnectPeriod: 4000,
    connectTimeout: 8000,
    protocolVersion: 4,
  });
  state.local = local;
  local.on("connect", () => {
    state.localOk = true;
    if (hostIsThisController(cfg.host)) {
      state.remote = local;
      state.remoteOk = true;
    }
    local.subscribe("homeassistant/#", { qos: 0 }, () => {});
    local.subscribe("/devices/form_logic_os/controls/#", { qos: 0 }, () => {});
    local.subscribe("devices/form_logic_os/controls/#", { qos: 0 }, () => {});
    subscribeHaCommandTopics(local);
    if (hostIsThisController(cfg.host)) scheduleDiscover();
  });
  local.on("message", (topic, buf, packet) => {
    if (onDeskHaCoverCommand(topic, buf, packet)) return;
    if (onDeskHaDaliCommand(topic, buf, packet)) return;
    const t = String(topic || "");
    if (/\/?flos\/dali\/[^/]+\/[^/]+\/(state|bri)$/i.test(t)) {
      publishToHaBroker(t, buf ? buf.toString("utf8") : "", true);
      return;
    }
    onBrokerMessage(topic, buf, packet);
  });
  local.on("offline", () => {
    state.localOk = false;
  });
  local.on("error", (err) => {
    state.lastError = String(err?.message || err || "local_mqtt");
  });
  if (hostIsThisController(cfg.host)) return;
  const remoteOpts = {
    clientId: `flos-ha-raw-${process.pid}`,
    reconnectPeriod: 4000,
    connectTimeout: 8000,
    protocolVersion: 4,
  };
  if (cfg.user) remoteOpts.username = cfg.user;
  if (cfg.password) remoteOpts.password = cfg.password;
  const remote = mqtt.connect(`mqtt://${cfg.host}:${cfg.port}`, remoteOpts);
  state.remote = remote;
  remote.on("connect", () => {
    state.remoteOk = true;
    state.lastError = "";
    subscribeHaCommandTopics(remote);
    scheduleDiscover();
  });
  remote.on("offline", () => {
    state.remoteOk = false;
  });
  remote.on("error", (err) => {
    state.lastError = String(err?.message || err || "ha_mqtt");
  });
  remote.on("message", onRemoteMessage);
  startHaDaliSidekick(cfg.host);
  startDaliStatePulse();
}

export function republishNamedDaliHa() {
  if (!state.running) startDeskHaBridge({ host: "127.0.0.1", port: 1883 });
  const named = haNamedDaliFromShelves(loadShelves());
  const keep = new Set(named.map((r) => r.uniqueId));
  const gws = new Set();
  for (const s of loadShelves()) {
    const gw = String(s?.deviceTopicKey || "");
    if (/^wb-dali_/i.test(gw)) gws.add(gw);
  }
  for (const gw of gws) {
    for (let bus = 1; bus <= 3; bus += 1) {
      for (let g = 0; g <= 15; g += 1) {
        const cid = `bus_${bus}_g${g}`;
        const canon = haDaliUniqueId(gw, cid);
        for (const uid of legacyHaDaliUniqueIds(gw, cid)) {
          if (uid !== canon && !keep.has(uid)) tombstoneUniqueId(uid);
        }
      }
    }
  }
  const names = [];
  for (const row of named) {
    publishDiscovery(row);
    echoRetained(row);
    names.push(String(row.payload?.name || ""));
  }
  return { ok: true, daliNamed: names.length, names };
}

export function startDeskHaBridge(input) {
  const norm = normalizeHaBroker(input);
  if (!norm.ok) return { ok: false, error: norm.error };
  const prev = readDeskHaConfig();
  const cfg = {
    version: 1,
    enabled: true,
    host: norm.host,
    port: norm.port,
    user: norm.user,
    password: norm.password || prev.password,
  };
  writeDeskHaConfig(cfg);
  connectPair(cfg);
  return publicStatus();
}

export function disableDeskHaBridge() {
  const cfg = { ...readDeskHaConfig(), enabled: false };
  writeDeskHaConfig(cfg);
  stopDeskHaBridge();
  return publicStatus();
}

export function resumeDeskHaBridgeFromDisk() {
  const cfg = readDeskHaConfig();
  if (!cfg.enabled || !cfg.host) return;
  connectPair(cfg);
}

export function deskHaStatus() {
  return publicStatus();
}
