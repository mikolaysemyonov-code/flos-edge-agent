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

const DRIVE = {
  curtain_button_open: "open",
  gate_button_open: "open",
  curtain_button_close: "close",
  gate_button_close: "close",
  curtain_button_stop: "stop",
  gate_button_stop: "stop",
};

function drivePress(sol) {
  const p = String(sol?.params?.press || "single").toLowerCase();
  if (p === "double") return "Double";
  if (p === "long") return "Long";
  if (p === "shortlong") return "Shortlong";
  return "Short";
}

function driveTopic(sol) {
  const dev = liveDeskDeviceKey(sol?.trigger?.deviceTopicKey);
  const cid = deskButtonCounter(sol?.trigger?.controlId, drivePress(sol), dev);
  if (!dev || !cid) return "";
  return "/devices/" + dev + "/controls/" + cid;
}

export function listDeskCurtainDriveBindings(solutions) {
  const list = Array.isArray(solutions) ? solutions : readDeskDocument().solutions || [];
  const out = [];
  for (const sol of list) {
    const kind = DRIVE[String(sol?.solutionId || "")];
    if (!kind) continue;
    const topic = driveTopic(sol);
    const loads = (sol.targets || []).map(pathOf).filter(Boolean).map(pair);
    if (!topic || !loads.length) continue;
    out.push({ id: String(sol.id || ""), topic, kind, loads });
  }
  return out;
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
  const edge = prev !== undefined && prev !== n;
  const hits = listDeskCurtainBindings(opts.solutions).filter((b) => b.topic === key);
  const sent = [];
  if (edge) for (const b of hits) {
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
  for (const b of listDeskCurtainDriveBindings(opts.solutions)) {
    if (b.topic !== key) continue;
    const prev = lastCount.get("drive:" + b.id);
    lastCount.set("drive:" + b.id, n);
    if (prev === undefined || prev === n) continue;
    for (const p of b.loads) {
      if (b.kind === "stop") {
        const a = mqttOnTopic(p.open);
        const c = mqttOnTopic(p.close);
        if (a) pub(a, "0", false);
        if (c) setTimeout(() => pub(c, "0", false), 40);
        if (a) sent.push(a);
      } else {
        const path = b.kind === "close" ? p.close : p.open;
        const onTopic = mqttOnTopic(path);
        if (!onTopic) continue;
        const ok = pub(onTopic, "1", false);
        if (ok !== false) sent.push(onTopic);
      }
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
