/**
 * Мост form_logic_os ↔ железо. Очередь 80 мс, skip-if-same. Не defineRule на канал.
 */
import fs from "node:fs";
import path from "node:path";
import { parseFlRtMap } from "./runtime-desk-pour-core.mjs";

const DELAY_MS = 80;
const HOLD_MS = 2500;
const cache = new Map();
const lastSent = new Map();
const lastBri = new Map();
const queued = new Map();
const physHold = new Map();
let publishFn = null;
let started = false;
let diskMap = null;
let diskMapAt = 0;

function deployDir() {
  return (
    process.env.FLOS_WB_RULES_DEPLOY_DIR ||
    process.env.REACTOR_WB_RULES_DEPLOY_DIR ||
    "/etc/wb-rules"
  ).trim();
}

function loadMap(opts = {}) {
  if (opts.map) return opts.map;
  if (opts.core) return parseFlRtMap(opts.core);
  const now = Date.now();
  if (diskMap && now - diskMapAt < 8000) return diskMap;
  try {
    diskMap = parseFlRtMap(fs.readFileSync(path.join(deployDir(), "00_core.js"), "utf8"));
  } catch {
    diskMap = { dimmers: [], relays: [] };
  }
  diskMapAt = now;
  return diskMap;
}

function physDevs(map) {
  if (map && map._phys) return map._phys;
  const s = new Set();
  for (const c of map?.dimmers || []) if (c?.pDev) s.add(c.pDev);
  for (const c of map?.relays || []) if (c?.pDev) s.add(c.pDev);
  if (map) map._phys = s;
  return s;
}

function ctl(dev, name) {
  return "/devices/" + dev + "/controls/" + name;
}

function parseCtl(topic) {
  const m = /^\/devices\/([^/]+)\/controls\/(.+?)(?:\/on)?$/.exec(String(topic || ""));
  if (!m) return null;
  return { dev: m[1], name: m[2] };
}

function onTopic(topic) {
  const t = String(topic || "");
  return t.endsWith("/on") ? t : t + "/on";
}

function isOn(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (s === "0" || s === "false" || s === "off" || s === "") return false;
  if (s === "1" || s === "true" || s === "on") return true;
  const n = Number(v);
  return Number.isFinite(n) ? n > 0 : Boolean(v);
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function enqueue(topic, payload, pub) {
  const key = onTopic(topic);
  const body = String(payload);
  const prev = queued.get(key);
  if (prev) clearTimeout(prev);
  queued.set(
    key,
    setTimeout(() => {
      queued.delete(key);
      if (lastSent.get(key) === body) return;
      lastSent.set(key, body);
      pub(key, body, false);
    }, DELAY_MS),
  );
}

function echo(topic, payload) {
  const key = onTopic(topic);
  return lastSent.get(key) === String(payload);
}

function writeVirt(cell, payload, pub) {
  enqueue(ctl("form_logic_os", cell), payload, pub);
}

function writePhys(dev, name, payload, pub) {
  noteFlRtPhysHold(dev, name, payload);
  enqueue(ctl(dev, name), payload, pub);
}

/** HA/стол только что записали шину — эхо старого wanted_level не должно включать virt обратно. */
export function noteFlRtPhysHold(dev, name, pct, ms = HOLD_MS) {
  const n = Number(pct);
  const key = ctl(dev, name);
  const add = Date.now() + Math.max(200, Number(ms) || HOLD_MS);
  const prev = physHold.get(key);
  const until = prev && Number(prev.until) > add ? Number(prev.until) : add;
  physHold.set(key, { pct: Number.isFinite(n) ? n : 0, until });
}

function cmdDimmer(cfg, fromBri, pub) {
  const on = isOn(cache.get(ctl("form_logic_os", cfg.vSw)));
  let bri = num(cache.get(ctl("form_logic_os", cfg.vBri)), 0);
  if (bri < 0) bri = 0;
  if (bri > 100) bri = 100;
  let wantOn = on;
  if (fromBri && !wantOn && bri > 0) {
    wantOn = true;
    writeVirt(cfg.vSw, "1", pub);
  }
  if (wantOn && bri < 8) {
    if (/_group_\d+$/i.test(String(cfg.pDev || ""))) return;
    const phys = num(cache.get(ctl(cfg.pDev, cfg.pBri)), 0);
    const last = num(lastBri.get(cfg.vSw), 0);
    bri = last > 15 ? last : phys > 15 ? phys : 100;
    writeVirt(cfg.vBri, String(bri), pub);
  } else if (wantOn && bri > 0) lastBri.set(cfg.vSw, bri);
  const wantBr = wantOn ? bri : 0;
  const levelOnly = cfg.pSw === cfg.pBri;
  const curBrRaw = cache.get(ctl(cfg.pDev, cfg.pBri));
  const curSwRaw = levelOnly ? curBrRaw : cache.get(ctl(cfg.pDev, cfg.pSw));
  const curBr = num(curBrRaw, 0);
  const curSw = levelOnly ? curBr > 0 : isOn(curSwRaw);
  const known = curBrRaw !== undefined || curSwRaw !== undefined;
  if (known && (curSw === wantOn || (levelOnly && curBr === wantBr)) && curBr === wantBr) return;
  writePhys(cfg.pDev, cfg.pBri, String(wantBr), pub);
  if (!levelOnly) writePhys(cfg.pDev, cfg.pSw, wantOn ? "1" : "0", pub);
}

function mirDimmer(cfg, pub) {
  const brNow = num(cache.get(ctl(cfg.pDev, cfg.pBri)), 0);
  if (/_group_\d+$/i.test(String(cfg.pDev || "")) && brNow <= 0) return;
  const hold = physHold.get(ctl(cfg.pDev, cfg.pBri));
  if (hold && Date.now() < hold.until && brNow !== hold.pct) return;
  const physOn = brNow > 0;
  const virtOn = isOn(cache.get(ctl("form_logic_os", cfg.vSw)));
  if (virtOn !== physOn) writeVirt(cfg.vSw, physOn ? "1" : "0", pub);
  const br = Math.max(0, Math.min(100, brNow));
  if (br > 0) lastBri.set(cfg.vSw, br);
  if (physOn && num(cache.get(ctl("form_logic_os", cfg.vBri)), NaN) !== br) {
    writeVirt(cfg.vBri, String(br), pub);
  }
}

export function resetDeskFlRtState() {
  for (const t of queued.values()) clearTimeout(t);
  queued.clear();
  cache.clear();
  lastSent.clear();
  lastBri.clear();
  physHold.clear();
  diskMap = null;
  diskMapAt = 0;
}

export function handleDeskFlRtMqtt(topic, payload, publish, opts = {}) {
  const pub = typeof publish === "function" ? publish : publishFn;
  if (typeof pub !== "function") return [];
  const parsed = parseCtl(topic);
  if (!parsed) return [];
  const body = String(payload ?? "").trim();
  const key = ctl(parsed.dev, parsed.name);
  const first = !cache.has(key);
  cache.set(key, body);
  if (echo(key, body)) return [];
  if (
    first &&
    parsed.dev === "form_logic_os" &&
    !/_bri$|_temp$/i.test(parsed.name) &&
    !isOn(body)
  ) {
    return [];
  }
  const map = loadMap(opts);
  if (parsed.dev !== "form_logic_os" && !physDevs(map).has(parsed.dev)) return [];
  const hit = [];
  for (const cfg of map.dimmers || []) {
    if (parsed.dev === "form_logic_os" && (parsed.name === cfg.vSw || parsed.name === cfg.vBri)) {
      cmdDimmer(cfg, parsed.name === cfg.vBri, pub);
      hit.push("cmd:" + cfg.vSw);
    } else if (parsed.dev === cfg.pDev && (parsed.name === cfg.pSw || parsed.name === cfg.pBri)) {
      mirDimmer(cfg, pub);
      hit.push("mir:" + cfg.vSw);
    } else if (cfg.vTemp && parsed.dev === "form_logic_os" && parsed.name === cfg.vTemp) {
      writePhys(cfg.pDev, cfg.pTemp, body, pub);
      hit.push("temp:" + cfg.vSw);
    } else if (cfg.pTemp && parsed.dev === cfg.pDev && parsed.name === cfg.pTemp) {
      writeVirt(cfg.vTemp, body, pub);
      hit.push("tmir:" + cfg.vSw);
    }
  }
  for (const cfg of map.relays || []) {
    if (parsed.dev === "form_logic_os" && parsed.name === cfg.vSw) {
      const want = isOn(body);
      const physRaw = cache.get(ctl(cfg.pDev, cfg.pSw));
      if (physRaw !== undefined && isOn(physRaw) === want) continue;
      writePhys(cfg.pDev, cfg.pSw, want ? "1" : "0", pub);
      hit.push("cmd:" + cfg.vSw);
    } else if (parsed.dev === cfg.pDev && parsed.name === cfg.pSw) {
      const on = isOn(body);
      if (isOn(cache.get(ctl("form_logic_os", cfg.vSw))) === on) continue;
      writeVirt(cfg.vSw, on ? "1" : "0", pub);
      hit.push("mir:" + cfg.vSw);
    }
  }
  return hit;
}

export function startDeskFlRtLoop(publish) {
  if (started || typeof publish !== "function") return;
  started = true;
  publishFn = publish;
  console.log("[desk-flrt] loop start");
}
