/**
 * Bang-bang климата в агенте. Не generic_thermostat на то же реле.
 */
import { listDeskClimateBindings } from "./runtime-desk-pour-climate.mjs";

const values = new Map();
const latch = new Map();
const switched = new Map();
const sensorAt = new Map();
const motionUntil = new Map();
let publishFn = null;
let started = false;
let timer = null;

function isOn(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (s === "0" || s === "false" || s === "off" || s === "") return false;
  if (s === "1" || s === "true" || s === "on") return true;
  const n = Number(v);
  return Number.isFinite(n) ? n > 0 : Boolean(v);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function coil(want, invert) {
  return invert ? !want : want;
}

export function decideClimateWant(b, ctx) {
  const now = ctx.now || Date.now();
  if (b.mode === "window") return { want: false, skip: !isOn(ctx.raw), stale: false };
  if (b.staleMs && ctx.lastSensorAt && now - ctx.lastSensorAt > b.staleMs) {
    return { want: false, skip: false, stale: true, forceOff: true };
  }
  const v = ctx.v;
  if (!Number.isFinite(v)) return { want: Boolean(ctx.latch), skip: true, stale: false };
  let next = Boolean(ctx.latch);
  let skip = false;
  if (b.mode === "range") {
    if (v <= b.lo) next = true;
    else if (v >= b.hi) next = false;
  } else if (b.mode === "lte") {
    const enabled = ctx.enabled !== false;
    const thr = Number.isFinite(ctx.thr) ? ctx.thr : b.thr;
    const h = b.hyst;
    if (!enabled) next = false;
    else if (v <= thr - h) next = true;
    else if (v >= thr + h) next = false;
    else if (v < thr) next = true;
    else skip = true;
    return {
      want: next,
      skip,
      stale: false,
      forceOn: enabled && Number.isFinite(v) && v < thr,
      forceOff: !enabled || (Number.isFinite(v) && v >= thr + h),
    };
  } else if (b.mode === "hum_motion") {
    let hum = Boolean(ctx.humLatch);
    if (v >= b.on) hum = true;
    else if (v <= b.off) hum = false;
    next = hum || now < Number(ctx.motionUntil || 0);
    return { want: next, skip: false, stale: false, humLatch: hum };
  } else {
    if (v >= b.on) next = true;
    else if (v <= b.off) next = false;
  }
  return { want: next, skip, stale: false };
}

function applyMin(b, want, prev, lastAt, now) {
  if (want === prev) return want;
  const elapsed = now - (lastAt || 0);
  if (prev && b.minOnMs && elapsed < b.minOnMs) return prev;
  if (!prev && b.minOffMs && elapsed < b.minOffMs) return prev;
  return want;
}

function flos(cell) {
  return "/devices/form_logic_os/controls/" + cell;
}

function enabledOf(b) {
  if (!b.enCell) return true;
  const raw = values.get(flos(b.enCell));
  if (raw === undefined || raw === "" || raw == null) return true;
  return isOn(raw);
}

function thrOf(b) {
  if (!b.thCell) return b.thr;
  const n = num(values.get(flos(b.thCell)));
  return Number.isFinite(n) ? n : b.thr;
}

function writeLoads(b, want, pub) {
  const on = coil(want, b.invert);
  for (const load of b.loads) pub(load.topic + "/on", on ? "1" : "0", false);
}

export function tickDeskClimate(now, publish, opts = {}) {
  const pub = typeof publish === "function" ? publish : publishFn;
  if (typeof pub !== "function") return [];
  const t = now || Date.now();
  const hit = [];
  for (const b of listDeskClimateBindings(opts.solutions)) {
    if (b.mode === "window") {
      const open = isOn(values.get(b.sensor));
      if (open) {
        writeLoads(b, false, pub);
        hit.push("win:" + b.id);
      }
      continue;
    }
    const v = num(values.get(b.sensor));
    const prev = latch.get(b.id) === true;
    const decided = decideClimateWant(b, {
      v,
      latch: prev,
      now: t,
      lastSensorAt: sensorAt.get(b.id),
      enabled: enabledOf(b),
      thr: thrOf(b),
      humLatch: latch.get(b.id + ":hum") === true,
      motionUntil: motionUntil.get(b.id),
      raw: values.get(b.sensor),
    });
    if (decided.humLatch != null) latch.set(b.id + ":hum", decided.humLatch);
    if (decided.skip && !decided.stale) continue;
    let want = decided.want;
    if (!decided.stale && !decided.forceOff && !decided.forceOn) {
      want = applyMin(b, want, prev, switched.get(b.id), t);
    }
    if (want !== prev) switched.set(b.id, t);
    latch.set(b.id, want);
    writeLoads(b, want, pub);
    hit.push((decided.stale ? "stale:" : "tick:") + b.id);
  }
  return hit;
}

export function resetDeskClimateState() {
  values.clear();
  latch.clear();
  switched.clear();
  sensorAt.clear();
  motionUntil.clear();
}

/** 1-Wire M1W2 «External Sensor N» — не MSW Temperature; иначе контур скипает и не пишет реле. */
export function isDeskClimateMqttControl(controlId) {
  const c = String(controlId || "");
  return (
    /Temperature|Humidity|CO2|VOC|Illuminance|External Sensor|^Sensor \d|^th_sol_/i.test(c) ||
    /^28-/.test(c)
  );
}

export function handleDeskClimateMqtt(topic, payload, publish, opts = {}) {
  const key = String(topic || "").replace(/\/on$/, "");
  const body = String(payload ?? "").trim();
  values.set(key, body);
  const pub = typeof publish === "function" ? publish : publishFn;
  const rows = listDeskClimateBindings(opts.solutions);
  const now = Date.now();
  for (const b of rows) {
    if (key === b.sensor) sensorAt.set(b.id, now);
    if (b.mode === "hum_motion" && b.aux && key === b.aux && isOn(body)) {
      motionUntil.set(b.id, now + b.motionHoldMs);
    }
  }
  if (typeof pub !== "function") return [];
  if (!rows.some((b) => key === b.sensor || key === b.aux || (b.thCell && key === flos(b.thCell)) || (b.enCell && key === flos(b.enCell)))) {
    return [];
  }
  return tickDeskClimate(now, pub, opts);
}

export function startDeskClimateLoop(publish) {
  if (started || typeof publish !== "function") return;
  started = true;
  publishFn = publish;
  timer = setInterval(() => tickDeskClimate(Date.now(), publishFn), 10_000);
  console.log("[desk-climate] loop start");
}
