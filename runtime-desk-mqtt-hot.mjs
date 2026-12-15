/**
 * Рабочая подписка MQTT. Не /devices/# — retain 432 модулей сажает event loop.
 */
import fs from "node:fs";
import path from "node:path";
import { parseFlRtMap } from "./runtime-desk-pour-core.mjs";
import { parseDeskDeviceKey } from "./runtime-desk-shelves.mjs";
import { deskMarkingPath } from "./runtime-desk-marking.mjs";
import { listDeskClimateBindings } from "./runtime-desk-pour-climate.mjs";
import { deskOccupancyMqttEnabled, listDeskOccupancyBindings } from "./runtime-desk-pour-occupancy.mjs";
import { loadSerialDeviceKeySet } from "./runtime-desk-serial-devices.mjs";
import { listDeskDaliHoldBindings } from "./runtime-desk-pour-dali-hold.mjs";
import { listDeskLedHoldBindings } from "./runtime-desk-pour-led-hold.mjs";
import { listDeskCurtainBindings, listDeskCurtainDriveBindings } from "./runtime-desk-pour-curtain.mjs";
import { listDeskSceneBindings } from "./runtime-desk-pour-scene-loop.mjs";
import { listDeskAudioBindings } from "./runtime-desk-pour-audio-loop.mjs";
import { listDeskMasterBindings } from "./runtime-desk-pour-master.mjs";

export const MQTT_MIRROR_HOT_WILDCARDS = [];

export const MQTT_MIRROR_ALL_TOPICS = ["/devices/#", "devices/#"];

function add(set, topic) {
  const t = String(topic || "").replace(/\/on$/, "");
  if (!t.startsWith("/devices/") || t.includes("#")) return;
  set.add(t);
}

function isWallKeyDevice(key) {
  const type = String(parseDeskDeviceKey(key)?.type || "");
  return /^(mcm8|mcm16|mcm24|mdi|gpio|wd14)$/i.test(type);
}

function wallKeyDeviceKeys(opts = {}) {
  const keys = new Set();
  if (Array.isArray(opts.wallKeys)) {
    for (const k of opts.wallKeys) {
      if (isWallKeyDevice(k)) keys.add(String(k));
    }
    return keys;
  }
  for (const sol of Array.isArray(opts.solutions) ? opts.solutions : []) {
    const k = String(sol?.trigger?.deviceTopicKey || "");
    if (isWallKeyDevice(k)) keys.add(k);
  }
  try {
    const file = path.join(path.dirname(deskMarkingPath()), "desk-last-shelves.json");
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const s of Array.isArray(json?.shelves) ? json.shelves : []) {
      const k = String(s?.deviceTopicKey || "");
      if (isWallKeyDevice(k)) keys.add(k);
    }
  } catch {
    /* no snapshot */
  }
  try {
    const dir = (process.env.FLOS_WB_RULES_DEPLOY_DIR || "/etc/wb-rules").trim();
    for (const name of ["00_core.js", "40_rules_user.js"]) {
      let t = "";
      try {
        t = fs.readFileSync(path.join(dir, name), "utf8");
      } catch {
        continue;
      }
      const re = /wb-(?:mcm8|mcm16|mcm24|mdi|gpio|wd14)_[\w:]+/gi;
      let m;
      while ((m = re.exec(t))) {
        if (isWallKeyDevice(m[0])) keys.add(m[0]);
      }
    }
  } catch {
    /* no rules */
  }
  return keys;
}

export function listDeskWallKeyWildcards(opts = {}) {
  const out = [];
  for (const key of wallKeyDeviceKeys(opts)) {
    out.push("/devices/" + key + "/controls/#");
  }
  return out;
}

function flRtPhys(opts) {
  if (opts.map) return opts.map;
  try {
    const dir = (process.env.FLOS_WB_RULES_DEPLOY_DIR || "/etc/wb-rules").trim();
    return parseFlRtMap(fs.readFileSync(path.join(dir, "00_core.js"), "utf8"));
  } catch {
    return { dimmers: [], relays: [] };
  }
}

export function listDeskMqttHotTopics(opts = {}) {
  const set = new Set(MQTT_MIRROR_HOT_WILDCARDS);
  // Один контроллер, WD14 EXT1_IN — иначе геркон в карточке не виден без WALL_KEYS.
  set.add("/devices/wb-gpio/controls/#");
  try {
    const serial = loadSerialDeviceKeySet();
    if (serial) {
      for (const key of serial) {
        if (/^wb-(?:led|ampled)_/i.test(key)) set.add("/devices/" + key + "/controls/#");
      }
    }
  } catch {
    /* no serial.conf */
  }
  const sol = opts.solutions;
  if (deskOccupancyMqttEnabled()) {
    for (const b of listDeskOccupancyBindings(sol)) add(set, b.sensor);
  }
  for (const b of listDeskClimateBindings(sol)) {
    add(set, b.sensor);
    add(set, b.aux);
    if (b.thCell) add(set, "/devices/form_logic_os/controls/" + b.thCell);
    if (b.enCell) add(set, "/devices/form_logic_os/controls/" + b.enCell);
  }
  for (const b of listDeskDaliHoldBindings(sol)) {
    add(set, b.long);
    add(set, b.shortlong);
    add(set, b.base);
  }
  for (const b of listDeskLedHoldBindings(sol)) {
    add(set, b.long);
    add(set, b.shortlong);
    add(set, b.base);
  }
  const addCurtainLoads = (loads) => {
    for (const p of loads || []) {
      const open = "/devices/" + String(p.open || "").replace("/", "/controls/");
      const close = "/devices/" + String(p.close || "").replace("/", "/controls/");
      add(set, open);
      add(set, close);
      if (open.startsWith("/devices/")) set.add(open + "/on");
      if (close.startsWith("/devices/")) set.add(close + "/on");
    }
  };
  for (const b of listDeskCurtainBindings(sol)) {
    add(set, b.topic);
    addCurtainLoads(b.loads);
  }
  for (const b of listDeskCurtainDriveBindings(sol)) {
    add(set, b.topic);
    addCurtainLoads(b.loads);
  }
  for (const b of listDeskSceneBindings(sol)) add(set, b.topic);
  for (const b of listDeskAudioBindings(sol)) {
    add(set, b.topic);
    add(set, b.long);
    add(set, b.shortlong);
    add(set, b.base);
  }
  for (const b of listDeskMasterBindings(sol)) add(set, b.topic);
  const map = flRtPhys(opts);
  for (const cfg of map.dimmers || []) {
    if (cfg.vSw) add(set, "/devices/form_logic_os/controls/" + cfg.vSw);
    if (cfg.vBri) add(set, "/devices/form_logic_os/controls/" + cfg.vBri);
    if (cfg.vTemp) add(set, "/devices/form_logic_os/controls/" + cfg.vTemp);
    if (cfg.pDev && cfg.pSw) add(set, "/devices/" + cfg.pDev + "/controls/" + cfg.pSw);
    if (cfg.pDev && cfg.pBri) add(set, "/devices/" + cfg.pDev + "/controls/" + cfg.pBri);
  }
  for (const cfg of map.relays || []) {
    if (cfg.vSw) add(set, "/devices/form_logic_os/controls/" + cfg.vSw);
    if (cfg.pDev && cfg.pSw) add(set, "/devices/" + cfg.pDev + "/controls/" + cfg.pSw);
  }
  const wantWall =
    opts.includeWallKeys === true ||
    Array.isArray(opts.wallKeys) ||
    String(process.env.FLOS_MQTT_WALL_KEYS || "").trim() === "1";
  if (wantWall) {
    for (const t of listDeskWallKeyWildcards(opts)) set.add(t);
  }
  return [...set].slice(0, 220);
}

export function mqttMirrorBusTopics(opts = {}) {
  if (process.env.FLOS_MQTT_MIRROR_ALL === "1") return MQTT_MIRROR_ALL_TOPICS;
  return listDeskMqttHotTopics(opts);
}
