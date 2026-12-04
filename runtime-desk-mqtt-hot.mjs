/**
 * Рабочая подписка MQTT. Не /devices/# — retain 432 модулей сажает event loop.
 */
import fs from "node:fs";
import path from "node:path";
import { parseFlRtMap } from "./runtime-desk-pour-core.mjs";
import { listDeskClimateBindings } from "./runtime-desk-pour-climate.mjs";
import { listDeskOccupancyBindings } from "./runtime-desk-pour-occupancy.mjs";
import { listDeskDaliHoldBindings } from "./runtime-desk-pour-dali-hold.mjs";
import { listDeskLedHoldBindings } from "./runtime-desk-pour-led-hold.mjs";
import { listDeskCurtainBindings, listDeskCurtainDriveBindings } from "./runtime-desk-pour-curtain.mjs";
import { listDeskSceneBindings } from "./runtime-desk-pour-scene-loop.mjs";
import { listDeskAudioBindings } from "./runtime-desk-pour-audio-loop.mjs";
import { listDeskMasterBindings } from "./runtime-desk-pour-master.mjs";

export const MQTT_MIRROR_HOT_WILDCARDS = [
  "/devices/form_logic_os/controls/#",
  "devices/form_logic_os/controls/#",
];

export const MQTT_MIRROR_ALL_TOPICS = ["/devices/#", "devices/#"];

function add(set, topic) {
  const t = String(topic || "").replace(/\/on$/, "");
  if (!t.startsWith("/devices/") || t.includes("#")) return;
  set.add(t);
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
  const sol = opts.solutions;
  for (const b of listDeskOccupancyBindings(sol)) add(set, b.sensor);
  for (const b of listDeskClimateBindings(sol)) {
    add(set, b.sensor);
    add(set, b.aux);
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
    if (cfg.pDev && cfg.pSw) add(set, "/devices/" + cfg.pDev + "/controls/" + cfg.pSw);
    if (cfg.pDev && cfg.pBri) add(set, "/devices/" + cfg.pDev + "/controls/" + cfg.pBri);
  }
  for (const cfg of map.relays || []) {
    if (cfg.pDev && cfg.pSw) add(set, "/devices/" + cfg.pDev + "/controls/" + cfg.pSw);
  }
  return [...set].slice(0, 400);
}

export function mqttMirrorBusTopics(opts = {}) {
  if (process.env.FLOS_MQTT_MIRROR_ALL === "1") return MQTT_MIRROR_ALL_TOPICS;
  return listDeskMqttHotTopics(opts);
}
