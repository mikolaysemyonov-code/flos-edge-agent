/**
 * Дабл → штора в агенте. В wb-rules нельзя: два setValue и preventsyield.
 */
import { physPath } from "./runtime-desk-pour-core.mjs";
import { deskButtonCounter, readDeskDocument } from "./runtime-desk-marking.mjs";
import { liveDeskDeviceKey } from "./runtime-desk-rules-marks.mjs";

const latches = new Map();
const lastCount = new Map();
let publishFn = null;
let started = false;

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

function mqttOnTopic(path) {
  const slash = String(path || "").indexOf("/");
  if (slash <= 0) return "";
  return "/devices/" + path.slice(0, slash) + "/controls/" + path.slice(slash + 1) + "/on";
}

function pressKind(sol) {
  const p = String(sol?.params?.press || "double").toLowerCase();
  if (p === "single") return "Short";
  if (p === "long") return "Long";
  if (p === "shortlong") return "Shortlong";
  return "Double";
}

function triggerTopic(sol) {
  const dev = liveDeskDeviceKey(sol?.trigger?.deviceTopicKey);
  const cid = deskButtonCounter(sol?.trigger?.controlId, pressKind(sol), dev);
  if (!dev || !cid) return "";
  return "/devices/" + dev + "/controls/" + cid;
}

function pair(path) {
  const open = String(path || "").replace(/ Close$/i, " Open");
  const close = open.replace(/ Open$/i, " Close");
  return { open, close };
}

export function isDeskCurtainToggle(sol) {
  return String(sol?.solutionId || "") === "curtain_button_toggle";
}

export function listDeskCurtainBindings(solutions) {
  const list = Array.isArray(solutions) ? solutions : readDeskDocument().solutions || [];
  const out = [];
  for (const sol of list) {
    if (!isDeskCurtainToggle(sol)) continue;
    const topic = triggerTopic(sol);
    const loads = (sol.targets || []).map(pathOf).filter(Boolean);
    if (!topic || !loads.length) continue;
    out.push({ id: String(sol.id || ""), topic, loads: loads.map(pair) });
  }
  return out;
}

export function resetDeskCurtainState() {
  latches.clear();
  lastCount.clear();
}

export function handleDeskCurtainMqtt(topic, payload, publish, opts = {}) {
  const pub = typeof publish === "function" ? publish : publishFn;
  if (typeof pub !== "function") return [];
  const key = String(topic || "");
  const n = String(payload ?? "").trim();
  if (!key || n === "" || n === "0") return [];
  const prev = lastCount.get(key);
  lastCount.set(key, n);
  if (prev === undefined || prev === n) return [];
  const hits = listDeskCurtainBindings(opts.solutions).filter((b) => b.topic === key);
  const sent = [];
  for (const b of hits) {
    const open = latches.get(b.id) !== true;
    latches.set(b.id, open);
    for (const p of b.loads) {
      const path = open ? p.open : p.close;
      const onTopic = mqttOnTopic(path);
      if (!onTopic) continue;
      const ok = pub(onTopic, "1", false);
      if (ok !== false) sent.push(onTopic);
    }
  }
  return sent;
}

export function startDeskCurtainLoop(publish) {
  if (started || typeof publish !== "function") return;
  started = true;
  publishFn = publish;
  console.log("[desk-curtain] loop start");
}
