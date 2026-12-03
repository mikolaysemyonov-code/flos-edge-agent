/**
 * Кнопка Ecler → /flos/audio. Hold — интервал в агенте.
 */
import { eclerTopics } from "./runtime-desk-ecler.mjs";
import { deskButtonCounter, readDeskDocument } from "./runtime-desk-marking.mjs";
import { liveDeskDeviceKey } from "./runtime-desk-rules-marks.mjs";

const last = new Map();
const timers = new Map();
let publishFn = null;
let started = false;

function buttonWhen(trig, kind) {
  const dev = liveDeskDeviceKey(trig?.deviceTopicKey);
  const cid = deskButtonCounter(trig?.controlId, kind, dev);
  if (!dev || !cid) return "";
  return "/devices/" + dev + "/controls/" + cid;
}

function pressKind(sol) {
  const p = String(sol?.params?.press || (sol?.solutionId === "audio_toggle" ? "double" : "single")).toLowerCase();
  if (p === "double") return "Double";
  if (p === "long") return "Long";
  if (p === "shortlong") return "Shortlong";
  return "Short";
}

function zones(sol) {
  return (sol.targets || []).map((t) => String(t?.deviceTopicKey || "").trim()).filter((k) => /^ecler-zero_/i.test(k));
}

function payloadOf(sol) {
  const sid = String(sol?.solutionId || "");
  if (sid === "audio_stop") return { state: "OFF" };
  if (sid === "audio_toggle") {
    const p = Number(sol?.params?.preset);
    return { toggle: true, preset: Number.isFinite(p) && p >= 1 ? Math.round(p) : 1 };
  }
  if (sid === "audio_volume") {
    const n = Number(sol?.params?.volume);
    return { state: "ON", volume: Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 40 };
  }
  const p = Number(sol?.params?.preset);
  return { state: "ON", play: true, preset: Number.isFinite(p) && p >= 1 ? Math.round(p) : 1 };
}

export function listDeskAudioBindings(solutions) {
  const list = Array.isArray(solutions) ? solutions : readDeskDocument().solutions || [];
  const out = [];
  for (const sol of list) {
    const sid = String(sol?.solutionId || "");
    const z = zones(sol);
    if (!z.length) continue;
    if (sid === "audio_volume_hold") {
      const long = buttonWhen(sol.trigger, "Long");
      const shortlong = buttonWhen(sol.trigger, "Shortlong");
      const base = long.replace(/\s+Long Press Counter$/i, "");
      if (!long || !shortlong) continue;
      out.push({ id: String(sol.id || ""), sid, zones: z, long, shortlong, base, hold: true });
    } else if (["audio_stop", "audio_toggle", "audio_volume", "audio_preset"].includes(sid)) {
      const topic = buttonWhen(sol.trigger, pressKind(sol));
      if (!topic) continue;
      out.push({ id: String(sol.id || ""), sid, zones: z, topic, payload: payloadOf(sol), hold: false });
    }
  }
  return out;
}

function send(z, payload, pub) {
  const js = JSON.stringify(payload);
  for (const id of z) pub(eclerTopics(id).command, js, false);
}

export function resetDeskAudioState() {
  for (const t of timers.values()) clearInterval(t);
  timers.clear();
  last.clear();
}

export function handleDeskAudioMqtt(topic, payload, publish, opts = {}) {
  const pub = typeof publish === "function" ? publish : publishFn;
  if (typeof pub !== "function") return [];
  const key = String(topic || "");
  const n = String(payload ?? "").trim();
  const hit = [];
  for (const b of listDeskAudioBindings(opts.solutions)) {
    if (b.hold) {
      if (key === b.base && (n === "0" || n === "false")) {
        const t = timers.get(b.id);
        if (t) clearInterval(t);
        timers.delete(b.id);
        hit.push("stop:" + b.id);
        continue;
      }
      if (n === "" || n === "0") continue;
      const prev = last.get(key);
      last.set(key, n);
      if (prev === undefined || prev === n) continue;
      const dir = key === b.long ? "inc" : key === b.shortlong ? "dec" : "";
      if (!dir) continue;
      const t = timers.get(b.id);
      if (t) clearInterval(t);
      send(b.zones, { volumeDir: dir }, pub);
      timers.set(b.id, setInterval(() => send(b.zones, { volumeDir: dir }, pub), 180));
      hit.push(dir + ":" + b.id);
      continue;
    }
    if (b.topic !== key || n === "" || n === "0") continue;
    const prev = last.get(key + ":" + b.id);
    last.set(key + ":" + b.id, n);
    if (prev === undefined || prev === n) continue;
    send(b.zones, b.payload, pub);
    hit.push("audio:" + b.id);
  }
  return hit;
}

export function startDeskAudioLoop(publish) {
  if (started || typeof publish !== "function") return;
  started = true;
  publishFn = publish;
  console.log("[desk-audio] loop start");
}
