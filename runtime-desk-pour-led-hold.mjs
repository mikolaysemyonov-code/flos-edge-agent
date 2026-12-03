/**
 * Удержание MCM → WB-LED Auto-Change. Таймер железа, не defineRule.
 */
import { physPath } from "./runtime-desk-pour-core.mjs";
import { deskButtonCounter, readDeskDocument } from "./runtime-desk-marking.mjs";
import { liveDeskDeviceKey } from "./runtime-desk-rules-marks.mjs";
import { parseDaliMqttId } from "./runtime-desk-dali.mjs";

const last = new Map();
const bri = new Map();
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

function splitPath(p) {
  const i = String(p || "").indexOf("/");
  if (i <= 0) return null;
  return { dev: p.slice(0, i), name: p.slice(i + 1) };
}

function ledLoads(targets) {
  const out = [];
  for (const t of targets || []) {
    const p = pathOf(t);
    if (!/\/Channel \d+$/i.test(p)) continue;
    if (parseDaliMqttId(p)) continue;
    const parts = splitPath(p);
    if (!parts) continue;
    out.push({
      channel: mqttCtl(parts.dev, parts.name),
      bri: mqttCtl(parts.dev, parts.name + " Brightness"),
      auto: mqttCtl(parts.dev, parts.name + " Auto-Change"),
    });
  }
  return out;
}

export function listDeskLedHoldBindings(solutions) {
  const list = Array.isArray(solutions) ? solutions : readDeskDocument().solutions || [];
  const out = [];
  for (const sol of list) {
    if (String(sol?.solutionId || "") !== "light_dim_hold_mcm") continue;
    const loads = ledLoads(sol.targets);
    const long = pressPath(sol.trigger, "Long");
    const shortlong = pressPath(sol.trigger, "Shortlong");
    const base = long.replace(/\s+Long Press Counter$/i, "");
    if (!loads.length || !long || !shortlong || !base) continue;
    out.push({ id: String(sol.id || ""), loads, long, shortlong, base });
  }
  return out;
}

function pubOn(pub, topic, value) {
  pub(topic.endsWith("/on") ? topic : topic + "/on", String(value), false);
}

function currentBri(b) {
  const n = Number(bri.get(b.loads[0].bri));
  return Number.isFinite(n) ? n : 0;
}

export function resetDeskLedHoldState() {
  last.clear();
  bri.clear();
}

export function handleDeskLedHoldMqtt(topic, payload, publish, opts = {}) {
  const pub = typeof publish === "function" ? publish : publishFn;
  if (typeof pub !== "function") return [];
  const key = String(topic || "");
  const n = String(payload ?? "").trim();
  for (const b of listDeskLedHoldBindings(opts.solutions)) {
    for (const load of b.loads) {
      if (key === load.bri) bri.set(load.bri, n);
    }
  }
  const rows = listDeskLedHoldBindings(opts.solutions);
  const hit = [];
  for (const b of rows) {
    if (key === b.base) {
      if (n === "0" || n === "false" || n === "off") {
        for (const load of b.loads) pubOn(pub, load.auto, 0);
        hit.push("stop:" + b.id);
      }
      continue;
    }
    if (n === "" || n === "0") continue;
    const prev = last.get(key);
    last.set(key, n);
    if (prev === undefined || prev === n) continue;
    if (key === b.long) {
      const level = currentBri(b);
      if (level <= 0) {
        for (const load of b.loads) {
          pubOn(pub, load.bri, 40);
          pubOn(pub, load.channel, 1);
        }
      }
      const dir = level >= 100 ? 1 : 2;
      for (const load of b.loads) pubOn(pub, load.auto, dir);
      hit.push("up:" + b.id);
    } else if (key === b.shortlong) {
      for (const load of b.loads) pubOn(pub, load.auto, 1);
      hit.push("dn:" + b.id);
    }
  }
  return hit;
}

export function startDeskLedHoldLoop(publish) {
  if (started || typeof publish !== "function") return;
  started = true;
  publishFn = publish;
  console.log("[desk-led-hold] loop start");
}
