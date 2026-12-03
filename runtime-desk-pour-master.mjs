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
const snapped = new Map();
const off = new Map();
let publishFn = null;
let started = false;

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
  return (
    "// мастер в агенте, не defineRule на пачку линий\n// " +
    sid +
    " " +
    when.replace("/devices/", "").replace("/controls/", "/") +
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
    out.push({
      id: String(sol.id || ""),
      sid,
      topic,
      loads,
      val: Number.isFinite(val) ? val : 1,
    });
  }
  return out;
}

function snapOf(path) {
  const cell = virtCell(path);
  if (!cell) return { pct: 0 };
  const on = String(flos.get(cell) ?? "").trim();
  const bri = Number(flos.get(cell + "_bri"));
  if (on === "0" || on === "false" || on === "off") return { pct: 0 };
  if (Number.isFinite(bri) && bri > 0) return { pct: Math.max(0, Math.min(100, bri)) };
  if (on === "1" || on === "true" || on === "on") return { pct: 100 };
  return { pct: 0 };
}

export function resetDeskMasterState() {
  last.clear();
  snapped.clear();
  off.clear();
}

export function handleDeskMasterMqtt(topic, payload, publish, opts = {}) {
  const pub = typeof publish === "function" ? publish : publishFn;
  const key = String(topic || "");
  const n = String(payload ?? "").trim();
  const fl = key.match(/^\/devices\/form_logic_os\/controls\/([^/]+)$/);
  if (fl) flos.set(fl[1], n);
  if (typeof pub !== "function") return [];
  const hit = [];
  for (const b of listDeskMasterBindings(opts.solutions)) {
    if (b.topic !== key) continue;
    if (n === "" || n === "0") continue;
    const prev = last.get(key + ":" + b.id);
    last.set(key + ":" + b.id, n);
    if (prev === undefined || prev === n) continue;
    if (b.sid === "custom_control_task") {
      for (const p of b.loads) {
        if (/\/Channel \d+$/i.test(p) || /\/wanted_level$/i.test(p)) publishLoadLevel(p, b.val, pub);
        else pub(pathToOn(p), String(b.val), false);
      }
      hit.push("set:" + b.id);
      continue;
    }
    if (b.sid === "light_all_off") {
      for (const p of b.loads) publishLoadLevel(p, 0, pub);
      hit.push("off:" + b.id);
      continue;
    }
    const isOff = off.get(b.id) === true;
    if (!isOff) {
      snapped.set(
        b.id,
        b.loads.map((p) => ({ path: p, pct: snapOf(p).pct })),
      );
      for (const p of b.loads) publishLoadLevel(p, 0, pub);
      off.set(b.id, true);
      hit.push("snap:" + b.id);
    } else {
      for (const row of snapped.get(b.id) || []) publishLoadLevel(row.path, row.pct, pub);
      off.set(b.id, false);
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
