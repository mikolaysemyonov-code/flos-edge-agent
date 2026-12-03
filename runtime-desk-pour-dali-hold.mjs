/**
 * Удержание MCM → шаг яркости/CCT DALI в form_logic_os. Таймер в агенте.
 */
import { virtCell, physPath } from "./runtime-desk-pour-core.mjs";
import { deskButtonCounter, readDeskDocument } from "./runtime-desk-marking.mjs";
import { liveDeskDeviceKey } from "./runtime-desk-rules-marks.mjs";
import { parseDaliMqttId } from "./runtime-desk-dali.mjs";

const last = new Map();
const timers = new Map();
const values = new Map();
let publishFn = null;
let started = false;

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

function mqttCtl(dev, ctl) {
  return "/devices/" + dev + "/controls/" + ctl;
}

function pressPath(trig, kind) {
  const dev = liveDeskDeviceKey(trig?.deviceTopicKey);
  const cid = deskButtonCounter(trig?.controlId, kind, dev);
  if (!dev || !cid) return "";
  return mqttCtl(dev, cid);
}

function inputBaseTopic(trig) {
  return pressPath(trig, "Long").replace(/\s+Long Press Counter$/i, "");
}

function daliCells(targets) {
  const out = [];
  for (const t of targets || []) {
    const p = pathOf(t).replace(/\/wanted_level$/i, "");
    if (!parseDaliMqttId(p)) continue;
    const cell = virtCell(pathOf(t));
    if (cell) out.push(cell);
  }
  return out;
}

function specFor(sol) {
  const sid = String(sol?.solutionId || "");
  if (sid === "light_cct_hold") return { field: "_temp", min: 153, max: 500, step: 12, def: 370 };
  if (sid === "light_dim_hold_mcm") return { field: "_bri", min: 0, max: 100, step: 4, def: 40 };
  return null;
}

export function listDeskDaliHoldBindings(solutions) {
  const list = Array.isArray(solutions) ? solutions : readDeskDocument().solutions || [];
  const out = [];
  for (const sol of list) {
    const spec = specFor(sol);
    if (!spec) continue;
    const cells = daliCells(sol.targets);
    const long = pressPath(sol.trigger, "Long");
    const shortlong = pressPath(sol.trigger, "Shortlong");
    const base = inputBaseTopic(sol.trigger);
    if (!cells.length || !long || !shortlong || !base) continue;
    out.push({ id: String(sol.id || ""), ...spec, cells, long, shortlong, base });
  }
  return out;
}

function stopTimer(id) {
  const t = timers.get(id);
  if (t) clearInterval(t);
  timers.delete(id);
}

function step(b, dir, pub) {
  const n = dir === "inc" ? b.step : -b.step;
  for (const cell of b.cells) {
    const key = cell + b.field;
    let v = Number(values.get(key));
    if (!Number.isFinite(v)) v = b.def;
    v += n;
    if (v < b.min) v = b.min;
    if (v > b.max) v = b.max;
    values.set(key, v);
    pub("/devices/form_logic_os/controls/" + key + "/on", String(v), false);
    if (b.field === "_bri") pub("/devices/form_logic_os/controls/" + cell + "/on", v > 0 ? "1" : "0", false);
    else if (v > 0) pub("/devices/form_logic_os/controls/" + cell + "/on", "1", false);
  }
}

function startTimer(b, dir, pub) {
  stopTimer(b.id);
  step(b, dir, pub);
  timers.set(b.id, setInterval(() => step(b, dir, pub), 180));
}

export function resetDeskDaliHoldState() {
  for (const t of timers.values()) clearInterval(t);
  timers.clear();
  last.clear();
  values.clear();
}

export function handleDeskDaliHoldMqtt(topic, payload, publish, opts = {}) {
  const pub = typeof publish === "function" ? publish : publishFn;
  if (typeof pub !== "function") return [];
  const key = String(topic || "");
  const n = String(payload ?? "").trim();
  const rows = listDeskDaliHoldBindings(opts.solutions);
  const hit = [];
  for (const b of rows) {
    if (key === b.base) {
      if (n === "0" || n === "false" || n === "off") {
        stopTimer(b.id);
        hit.push("stop:" + b.id);
      }
      continue;
    }
    if (n === "" || n === "0") continue;
    const prev = last.get(key);
    last.set(key, n);
    if (prev === undefined || prev === n) continue;
    if (key === b.long) {
      startTimer(b, "inc", pub);
      hit.push("up:" + b.id);
    } else if (key === b.shortlong) {
      startTimer(b, "dec", pub);
      hit.push("dn:" + b.id);
    }
  }
  return hit;
}

export function startDeskDaliHoldLoop(publish) {
  if (started || typeof publish !== "function") return;
  started = true;
  publishFn = publish;
  console.log("[desk-dali-hold] loop start");
}
