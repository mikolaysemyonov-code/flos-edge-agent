/**
 * Сцены и охрана по кнопке/датчику. Пишем virt, мост fl_rt доводит до железа.
 */
import { physPath } from "./runtime-desk-pour-core.mjs";
import { deskButtonCounter, readDeskDocument } from "./runtime-desk-marking.mjs";
import { liveDeskDeviceKey } from "./runtime-desk-rules-marks.mjs";
import { SCENE_LEVEL } from "./runtime-desk-pour-scenes.mjs";
import { publishLoadLevel, pathToOn } from "./runtime-desk-pour-virt-mqtt.mjs";

const last = new Map();
let publishFn = null;
let started = false;

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

function pressKind(sol) {
  const p = String(sol?.params?.press || "single").toLowerCase();
  if (p === "double") return "Double";
  if (p === "long") return "Long";
  if (p === "shortlong") return "Shortlong";
  return "Short";
}

function pressTopic(trig, kind) {
  const dev = liveDeskDeviceKey(trig?.deviceTopicKey);
  const cid = deskButtonCounter(trig?.controlId, kind || "Short", dev);
  if (!dev || !cid) return "";
  return "/devices/" + dev + "/controls/" + cid;
}

function clampPct(n, fallback) {
  const v = Number(n);
  if (Number.isFinite(v)) return Math.max(0, Math.min(100, v));
  return fallback;
}

function isOn(v) {
  const s = String(v ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "on" || (Number(v) > 0 && s !== "0");
}

export function listDeskSceneBindings(solutions) {
  const list = Array.isArray(solutions) ? solutions : readDeskDocument().solutions || [];
  const out = [];
  for (const sol of list) {
    const sid = String(sol?.solutionId || "");
    const fallback = SCENE_LEVEL[sid];
    if (fallback == null && sid !== "lock_button_set" && sid !== "leak_close_valves" && sid !== "siren_motion") {
      continue;
    }
    const loads = (sol.targets || []).filter((t) => pathOf(t));
    if (!loads.length) continue;
    const sensor = sid === "leak_close_valves" || sid === "siren_motion";
    out.push({
      id: String(sol.id || ""),
      sid,
      topic: sensor ? pathToOn(pathOf(sol.trigger)).replace(/\/on$/, "") : pressTopic(sol.trigger, pressKind(sol)),
      sensor,
      fallback: fallback == null ? 100 : clampPct(sol?.params?.level, fallback),
      loads: loads.map((t) => ({ path: pathOf(t), pct: clampPct(t.level, fallback == null ? 100 : clampPct(sol?.params?.level, fallback)) })),
    });
  }
  return out;
}

export function resetDeskSceneState() {
  last.clear();
}

export function handleDeskSceneMqtt(topic, payload, publish, opts = {}) {
  const pub = typeof publish === "function" ? publish : publishFn;
  if (typeof pub !== "function") return [];
  const key = String(topic || "");
  const n = String(payload ?? "").trim();
  const hit = [];
  for (const b of listDeskSceneBindings(opts.solutions)) {
    if (b.topic !== key) continue;
    if (b.sensor) {
      if (!isOn(n)) continue;
      for (const load of b.loads) publishLoadLevel(load.path, 100, pub);
      hit.push("sec:" + b.id);
      continue;
    }
    if (n === "" || n === "0") continue;
    const prev = last.get(key + ":" + b.id);
    last.set(key + ":" + b.id, n);
    if (prev === undefined || prev === n) continue;
    for (const load of b.loads) publishLoadLevel(load.path, load.pct, pub);
    hit.push("scene:" + b.id);
  }
  return hit;
}

export function startDeskSceneLoop(publish) {
  if (started || typeof publish !== "function") return;
  started = true;
  publishFn = publish;
  console.log("[desk-scene] loop start");
}
