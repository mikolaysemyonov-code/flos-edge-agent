/**
 * Движение / геркон / ночной путь. Таймер offDelay в агенте, не setTimeout в rules.
 */
import fs from "node:fs";
import path from "node:path";
import { physPath } from "./runtime-desk-pour-core.mjs";
import { readDeskDocument } from "./runtime-desk-marking.mjs";
import { publishLoadLevel } from "./runtime-desk-pour-virt-mqtt.mjs";

export const DESK_OCCUPANCY_IDS = new Set([
  "light_motion",
  "light_night_path",
  "stair_light_motion",
  "light_reed_on",
]);

/** Карточка геркона/движения должна работать без ручного .env. 0 — явный отказ (1 ГБ). */
export function deskOccupancyMqttEnabled() {
  return String(process.env.FLOS_MQTT_OCCUPANCY ?? "1").trim() !== "0";
}

const timers = new Map();
const lastOn = new Map();
let publishFn = null;
let started = false;
let bindCache = null;
let bindCacheAt = 0;
let sensorSet = null;

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

function mqttCtl(path) {
  const i = String(path || "").indexOf("/");
  if (i <= 0) return "";
  return "/devices/" + path.slice(0, i) + "/controls/" + path.slice(i + 1);
}

function isOn(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (s === "0" || s === "false" || s === "off" || s === "") return false;
  if (s === "1" || s === "true" || s === "on") return true;
  const n = Number(v);
  return Number.isFinite(n) ? n > 0 : Boolean(v);
}

function defaults(sid) {
  if (sid === "light_night_path") return { level: 15, offDelay: 45 };
  if (sid === "stair_light_motion") return { level: 100, offDelay: 60 };
  if (sid === "light_reed_on") return { level: 100, offDelay: 0 };
  return { level: 100, offDelay: 0 };
}

export function listDeskOccupancyBindings(solutions) {
  if (solutions == null && bindCache && Date.now() - bindCacheAt < 8000) return bindCache;
  const list = Array.isArray(solutions) ? solutions : readDeskDocument().solutions || [];
  const out = [];
  for (const sol of list) {
    const sid = String(sol?.solutionId || "");
    if (!DESK_OCCUPANCY_IDS.has(sid)) continue;
    const sensor = mqttCtl(pathOf(sol.trigger));
    const loads = (sol.targets || []).map(pathOf).filter(Boolean);
    if (!sensor || !loads.length) continue;
    const d = defaults(sid);
    const p = sol?.params || {};
    const level = Number(p.level);
    const nightLevel = Number(p.nightLevel);
    const dayFrom = Number(p.dayFrom);
    const nightFrom = Number(p.nightFrom);
    const off = Number(p.offDelay);
    out.push({
      id: String(sol.id || ""),
      sid,
      sensor,
      loads,
      level: Number.isFinite(level) ? Math.max(0, Math.min(100, level)) : d.level,
      nightLevel: Number.isFinite(nightLevel) ? Math.max(0, Math.min(100, nightLevel)) : 20,
      dayFrom: Number.isFinite(dayFrom) ? Math.max(0, Math.min(23, Math.floor(dayFrom))) : 9,
      nightFrom: Number.isFinite(nightFrom) ? Math.max(0, Math.min(23, Math.floor(nightFrom))) : 21,
      offDelayMs: Math.max(0, Math.floor(Number.isFinite(off) ? off : d.offDelay)) * 1000,
    });
  }
  if (!out.length) {
    for (const row of occupancyFromUserJs()) out.push(row);
  }
  if (solutions == null) {
    bindCache = out;
    bindCacheAt = Date.now();
    sensorSet = new Set(out.map((b) => b.sensor));
  }
  return out;
}

function occupancyFromUserJs() {
  const dir = (process.env.FLOS_WB_RULES_DEPLOY_DIR || "/etc/wb-rules").trim();
  let t = "";
  try {
    t = fs.readFileSync(path.join(dir, "40_rules_user.js"), "utf8");
  } catch {
    return [];
  }
  const out = [];
  const block =
    /desk_sol_owner:(\S+)[\s\S]*?присутствие в агенте[\s\S]*?\/\/ (\S+) level (\d+) offDelay (\d+)([\s\S]*?)desk_sol_end:\1/g;
  let m;
  while ((m = block.exec(t))) {
    const sensor = mqttCtl(m[2]);
    const loads = [];
    const loadRe = /\/\/ load (\S+(?: \S+)*)/g;
    let lm;
    const chunk = m[5] || "";
    while ((lm = loadRe.exec(chunk))) loads.push(lm[1].trim());
    if (!sensor || !loads.length) continue;
    const off = Number(m[4]);
    out.push({
      id: String(m[1]),
      sid: "light_reed_on",
      sensor,
      loads,
      level: Number(m[3]) || 100,
      nightLevel: 20,
      dayFrom: 9,
      nightFrom: 21,
      offDelayMs: Math.max(0, Math.floor(Number.isFinite(off) ? off : 0)) * 1000,
    });
  }
  return out;
}

export function isDeskOccupancySensorTopic(topic) {
  const key = String(topic || "").replace(/\/on$/, "");
  listDeskOccupancyBindings();
  return Boolean(sensorSet && sensorSet.has(key));
}

function apply(b, pct, pub) {
  for (const p of b.loads) publishLoadLevel(p, pct, pub);
}

function clampHour(n, d) {
  const x = Number(n);
  return Number.isFinite(x) ? Math.max(0, Math.min(23, Math.floor(x))) : d;
}

/** Ночь: с nightFrom до dayFrom (через полночь). 9…21 — день. */
export function reedLevelAt(b, now = new Date()) {
  const day = Number.isFinite(Number(b?.level)) ? Number(b.level) : 100;
  if (String(b?.sid || "") !== "light_reed_on") return day;
  const hh = now.getHours();
  const dayFrom = clampHour(b.dayFrom, 9);
  const nightFrom = clampHour(b.nightFrom, 21);
  const night = hh >= nightFrom || hh < dayFrom;
  const nightL = Number.isFinite(Number(b?.nightLevel)) ? Number(b.nightLevel) : 20;
  return night ? nightL : day;
}

export function resetDeskOccupancyState() {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  lastOn.clear();
  bindCache = null;
  bindCacheAt = 0;
  sensorSet = null;
}

export function handleDeskOccupancyMqtt(topic, payload, publish, opts = {}) {
  const pub = typeof publish === "function" ? publish : publishFn;
  if (typeof pub !== "function") return [];
  const key = String(topic || "");
  const on = isOn(payload);
  const hit = [];
  for (const b of listDeskOccupancyBindings(opts.solutions)) {
    if (b.sensor !== key) continue;
    if (lastOn.get(b.id) === on) continue;
    lastOn.set(b.id, on);
    const prev = timers.get(b.id);
    if (prev) clearTimeout(prev);
    timers.delete(b.id);
    if (on) {
      apply(b, reedLevelAt(b, opts.now || new Date()), pub);
      hit.push("on:" + b.id);
    } else if (b.offDelayMs > 0) {
      timers.set(b.id, setTimeout(() => apply(b, 0, pub), b.offDelayMs));
      hit.push("hold:" + b.id);
    } else {
      apply(b, 0, pub);
      hit.push("off:" + b.id);
    }
  }
  return hit;
}

export function startDeskOccupancyLoop(publish) {
  if (started || typeof publish !== "function") return;
  started = true;
  publishFn = publish;
  console.log("[desk-occupancy] loop start");
}
