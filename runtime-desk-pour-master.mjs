/**
 * Мастер OFF, restore, custom set. В rules stub — иначе then на 80 линий бьёт щит.
 */
import { physPath, virtCell } from "./runtime-desk-pour-core.mjs";
import { deskButtonCounter, readDeskDocument } from "./runtime-desk-marking.mjs";
import { liveDeskDeviceKey } from "./runtime-desk-rules-marks.mjs";
import { publishLoadLevel, pathToOn } from "./runtime-desk-pour-virt-mqtt.mjs";

export const DESK_MASTER_IDS = new Set([
  "light_all_off",
  "master_power_off_restore",
  "custom_control_task",
]);

const last = new Map();
const flos = new Map();
const phys = new Map();
const snapped = new Map();
const off = new Map();
const held = new Map();
const firedHold = new Map();
const longTimers = new Map();
const LONG_MS = 700;
let publishFn = null;
let started = false;

function isOn(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (s === "0" || s === "false" || s === "off" || s === "") return false;
  if (s === "1" || s === "true" || s === "on") return true;
  const n = Number(v);
  return Number.isFinite(n) ? n > 0 : Boolean(v);
}

function restoreOn(params) {
  const v = params?.restoreDouble;
  return v === true || v === 1 || v === "1" || v === "on";
}

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

function pressTopic(trig, kind) {
  const dev = liveDeskDeviceKey(trig?.deviceTopicKey);
  const cid = deskButtonCounter(trig?.controlId, kind || "Short", dev);
  if (!dev || !cid) return "";
  return "/devices/" + dev + "/controls/" + cid;
}

function pressKind(sol, fallback) {
  const p = String(sol?.params?.press || fallback).toLowerCase();
  if (p === "double") return "Double";
  if (p === "long") return "Long";
  if (p === "shortlong") return "Shortlong";
  return "Short";
}

export function isDeskMasterSolution(sol) {
  return DESK_MASTER_IDS.has(String(sol?.solutionId || ""));
}

export function emitDeskMaster(sol) {
  const sid = String(sol?.solutionId || "");
  if (!DESK_MASTER_IDS.has(sid)) return "";
  const when =
    sid === "light_all_off" ? pressTopic(sol.trigger, "Long") : pressTopic(sol.trigger, pressKind(sol, "single"));
  const loads = (sol.targets || []).map(pathOf).filter(Boolean);
  if (!when || !loads.length) return "";
  const dbl = sid === "light_all_off" && restoreOn(sol.params) ? pressTopic(sol.trigger, "Double") : "";
  return (
    "// мастер в агенте, не defineRule на пачку линий\n// " +
    sid +
    " " +
    when.replace("/devices/", "").replace("/controls/", "/") +
    (dbl ? "\n// double restore " + dbl.replace("/devices/", "").replace("/controls/", "/") : "") +
    "\n" +
    loads.map((p) => "// load " + p).join("\n") +
    "\n"
  );
}

export function listDeskMasterBindings(solutions) {
  const list = Array.isArray(solutions) ? solutions : readDeskDocument().solutions || [];
  const out = [];
  for (const sol of list) {
    const sid = String(sol?.solutionId || "");
    if (!DESK_MASTER_IDS.has(sid)) continue;
    const kind = sid === "light_all_off" ? "Long" : pressKind(sol, "single");
    const topic = pressTopic(sol.trigger, kind);
    const loads = (sol.targets || []).map(pathOf).filter(Boolean);
    if (!topic || !loads.length) continue;
    const val = Number(sol?.params?.val);
    const input = inputBaseOf(topic);
    out.push({
      id: String(sol.id || ""),
      sid,
      topic,
      double: sid === "light_all_off" ? pressTopic(sol.trigger, "Double") : "",
      input,
      restore: sid === "light_all_off" && restoreOn(sol.params),
      loads,
      val: Number.isFinite(val) ? val : 1,
    });
  }
  const seen = new Set();
  return out.filter((b) => {
    const k = b.sid + "\0" + b.input;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function snapOf(path) {
  const cell = virtCell(path);
  const virtOn = cell ? flos.get(cell) : undefined;
  const virtBri = cell ? Number(flos.get(cell + "_bri")) : NaN;
  const pOn = phys.get(path);
  const pBri = Number(phys.get(path.replace(/(Channel \d+)$/i, "$1 Brightness")));
  const on = isOn(virtOn) || isOn(pOn);
  if (!on) return { pct: 0 };
  if (Number.isFinite(virtBri) && virtBri > 0) return { pct: Math.max(0, Math.min(100, virtBri)) };
  if (Number.isFinite(pBri) && pBri > 0) return { pct: Math.max(0, Math.min(100, pBri)) };
  return { pct: 100 };
}

function snapAndOff(b, pub) {
  snapped.set(
    b.id,
    b.loads.map((p) => ({ path: p, pct: snapOf(p).pct })),
  );
  for (const p of b.loads) publishLoadLevel(p, 0, pub);
  off.set(b.id, true);
}

function restoreSnap(b, pub) {
  for (const row of snapped.get(b.id) || []) publishLoadLevel(row.path, row.pct, pub);
  off.set(b.id, false);
}

export function resetDeskMasterState() {
  last.clear();
  snapped.clear();
  off.clear();
  held.clear();
  firedHold.clear();
  phys.clear();
  for (const t of longTimers.values()) clearTimeout(t);
  longTimers.clear();
}

function inputBaseOf(counterTopic) {
  return String(counterTopic || "").replace(/ (Single|Short|Long|Shortlong|Double) Press Counter$/i, "");
}

function fireLong(inputKey, pub, opts) {
  if (firedHold.get(inputKey)) return [];
  const hit = [];
  for (const b of listDeskMasterBindings(opts.solutions)) {
    if (b.sid !== "light_all_off" || b.input !== inputKey) continue;
    firedHold.set(inputKey, true);
    snapAndOff(b, pub);
    hit.push("off:" + b.id);
  }
  return hit;
}

export function handleDeskMasterMqtt(topic, payload, publish, opts = {}) {
  const pub = typeof publish === "function" ? publish : publishFn;
  const key = String(topic || "");
  const n = String(payload ?? "").trim();
  const fl = key.match(/^\/devices\/form_logic_os\/controls\/([^/]+)$/);
  if (fl) flos.set(fl[1], n);
  const physM = key.match(/^\/devices\/([^/]+)\/controls\/(.+)$/);
  if (physM && physM[1] !== "form_logic_os") phys.set(physM[1] + "/" + physM[2], n);
  if (/^\/devices\/[^/]+\/controls\/Input \d+$/i.test(key)) {
    held.set(key, n);
    if (isOn(n)) {
      firedHold.delete(key);
      const prevT = longTimers.get(key);
      if (prevT) clearTimeout(prevT);
      if (typeof pub === "function") {
        longTimers.set(
          key,
          setTimeout(() => {
            if (!isOn(held.get(key))) return;
            fireLong(key, pub, opts);
          }, LONG_MS),
        );
      }
    } else {
      const prevT = longTimers.get(key);
      if (prevT) clearTimeout(prevT);
      longTimers.delete(key);
    }
    return [];
  }
  if (typeof pub !== "function") return [];
  const hit = [];
  for (const b of listDeskMasterBindings(opts.solutions)) {
    if (b.sid === "light_all_off" && b.double && key === b.double) {
      if (n === "" || n === "0") continue;
      const prev = last.get(key + ":" + b.id);
      last.set(key + ":" + b.id, n);
      if (prev === undefined || prev === n) continue;
      if (!b.restore) continue;
      restoreSnap(b, pub);
      hit.push("rest:" + b.id);
      continue;
    }
    if (b.topic !== key) continue;
    if (n === "" || n === "0") continue;
    const prev = last.get(key + ":" + b.id);
    last.set(key + ":" + b.id, n);
    const live = isOn(held.get(inputBaseOf(key)));
    if (b.sid === "light_all_off") {
      if (!live || firedHold.get(b.input)) continue;
      hit.push(...fireLong(b.input, pub, opts));
      continue;
    }
    if (prev === n) continue;
    if (prev === undefined && !live) continue;
    if (b.sid === "custom_control_task") {
      for (const p of b.loads) {
        if (/\/Channel \d+$/i.test(p) || /\/wanted_level$/i.test(p)) publishLoadLevel(p, b.val, pub);
        else pub(pathToOn(p), String(b.val), false);
      }
      hit.push("set:" + b.id);
      continue;
    }
    const isOff = off.get(b.id) === true;
    if (!isOff) {
      snapAndOff(b, pub);
      hit.push("snap:" + b.id);
    } else {
      restoreSnap(b, pub);
      hit.push("rest:" + b.id);
    }
  }
  return hit;
}

export function startDeskMasterLoop(publish) {
  if (started || typeof publish !== "function") return;
  started = true;
  publishFn = publish;
  console.log("[desk-master] loop start");
}
