/**
 * Свет по солнцу. NOAA в агенте (MQTT). В wb-rules нельзя: setValue из
 * setInterval/then даёт preventsyield (lib.js:253).
 */
import { physPath, virtCell } from "./runtime-desk-pour-core.mjs";
import { readDeskDocument } from "./runtime-desk-marking.mjs";
import { flosOn } from "./runtime-desk-pour-virt-mqtt.mjs";

export const DESK_ASTRO_IDS = new Set(["scene_astro_on"]);

const stamps = new Map();
let loopStarted = false;
let loopBorn = 0;

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

function num(params, key, fallback) {
  const n = Number(params?.[key]);
  return Number.isFinite(n) ? n : fallback;
}

function clampOffset(n) {
  return Math.max(-180, Math.min(180, Math.round(Number(n) || 0)));
}

export function deskSunUtcHours(lat, lon, year, month, day, rising, zenithDeg) {
  const zenith = Number.isFinite(zenithDeg) ? zenithDeg : 90.833;
  const N1 = Math.floor((275 * month) / 9);
  const N2 = Math.floor((month + 9) / 12);
  const N3 = 1 + Math.floor((year - 4 * Math.floor(year / 4) + 2) / 3);
  const N = N1 - N2 * N3 + day - 30;
  const lngHour = lon / 15;
  const t = N + ((rising ? 6 : 18) - lngHour) / 24;
  const M = 0.9856 * t - 3.289;
  let L = M + 1.916 * Math.sin((M * Math.PI) / 180) + 0.02 * Math.sin((2 * M * Math.PI) / 180) + 282.634;
  L = ((L % 360) + 360) % 360;
  let RA = (180 / Math.PI) * Math.atan(0.91764 * Math.tan((L * Math.PI) / 180));
  RA = ((RA % 360) + 360) % 360;
  RA += Math.floor(L / 90) * 90 - Math.floor(RA / 90) * 90;
  RA /= 15;
  const sinDec = 0.39782 * Math.sin((L * Math.PI) / 180);
  const cosDec = Math.cos(Math.asin(sinDec));
  const cosH =
    (Math.cos((zenith * Math.PI) / 180) - sinDec * Math.sin((lat * Math.PI) / 180)) /
    (cosDec * Math.cos((lat * Math.PI) / 180));
  if (cosH > 1 || cosH < -1) return null;
  let H = (180 / Math.PI) * Math.acos(cosH);
  if (rising) H = 360 - H;
  H /= 15;
  const UT = H + RA - 0.06571 * t - 6.622 - lngHour;
  return ((UT % 24) + 24) % 24;
}

export function deskSunLocalMinutes(lat, lon, year, month, day, rising, zenithDeg, tzMin) {
  const utc = deskSunUtcHours(lat, lon, year, month, day, rising, zenithDeg);
  if (utc == null) return null;
  let m = Math.round(utc * 60 + Number(tzMin || 0));
  m %= 1440;
  if (m < 0) m += 1440;
  return m;
}

export function isDeskAstroSolution(sol) {
  return DESK_ASTRO_IDS.has(String(sol?.solutionId || ""));
}

/** Снимает старый helper с диска; в новые правила не пишем. */
export function emitDeskAstroHelper() {
  return "";
}

function wrapMin(m) {
  let x = Number(m) || 0;
  x %= 1440;
  if (x < 0) x += 1440;
  return x;
}

export function deskMinClock(m) {
  const x = wrapMin(m);
  const h = Math.floor(x / 60);
  const mm = x % 60;
  return String(h).padStart(2, "0") + ":" + String(mm).padStart(2, "0");
}

/** Снимок для /runtime/health — не зависит от docker logs. */
export function deskAstroHealth(opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  const list = Array.isArray(opts.solutions) ? opts.solutions : readDeskDocument().solutions || [];
  const y = now.getFullYear();
  const mo = now.getMonth() + 1;
  const d = now.getDate();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const tz = -now.getTimezoneOffset();
  const cards = [];
  for (const sol of list.filter(isDeskAstroSolution)) {
    const n = (sol.targets || []).filter((t) => pathOf(t)).length;
    const lat = Math.max(-89.9, Math.min(89.9, num(sol.params, "lat", 55.75)));
    const lon = Math.max(-180, Math.min(180, num(sol.params, "lon", 37.62)));
    const offsetOn = clampOffset(num(sol.params, "offsetOn", num(sol.params, "offsetMin", -15)));
    const offsetOff = clampOffset(num(sol.params, "offsetOff", 15));
    const zenith = String(sol.params?.event || "sunset").toLowerCase() === "dusk" ? 96 : 90.833;
    const setMin = deskSunLocalMinutes(lat, lon, y, mo, d, false, zenith, tz);
    const riseMin = deskSunLocalMinutes(lat, lon, y, mo, d, true, zenith, tz);
    cards.push({
      id: String(sol.id || ""),
      n,
      on: setMin == null ? null : deskMinClock(wrapMin(setMin + offsetOn)),
      off: riseMin == null ? null : deskMinClock(wrapMin(riseMin + offsetOff)),
      now: deskMinClock(nowMin),
    });
  }
  return { loop: loopStarted, cards };
}

function nightLoads(sol, targets) {
  const mode = String(sol?.params?.nightOff || "none").toLowerCase();
  const picked = (Array.isArray(sol?.nightTargets) ? sol.nightTargets : []).filter((t) => pathOf(t));
  if (mode === "all") return targets;
  if (mode === "some" || picked.length) return picked.length ? picked : [];
  return [];
}

function mqttOnTopic(path) {
  const cell = virtCell(path);
  if (cell) return flosOn(cell);
  const slash = String(path || "").indexOf("/");
  if (slash <= 0) return "";
  return "/devices/" + path.slice(0, slash) + "/controls/" + path.slice(slash + 1) + "/on";
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fanOut(publish, targets, on) {
  const payload = on ? "1" : "0";
  let n = 0;
  let mqtt = 0;
  for (const t of targets) {
    const topic = mqttOnTopic(pathOf(t));
    if (!topic) continue;
    n += 1;
    const ok = publish(topic, payload, false);
    if (ok !== false) mqtt += 1;
    await sleep(80);
  }
  return { n, mqtt };
}

export function resetDeskAstroStamps() {
  stamps.clear();
}

export async function runDeskAstroTick(publish, opts = {}) {
  if (typeof publish !== "function") return [];
  const now = opts.now instanceof Date ? opts.now : new Date();
  const list = Array.isArray(opts.solutions) ? opts.solutions : readDeskDocument().solutions || [];
  const sols = list.filter(isDeskAstroSolution);
  const y = now.getFullYear();
  const mo = now.getMonth() + 1;
  const d = now.getDate();
  const day = y + "-" + mo + "-" + d;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const tz = -now.getTimezoneOffset();
  const fired = [];
  for (const sol of sols) {
    const targets = (sol.targets || []).filter((t) => pathOf(t));
    if (!targets.length) continue;
    const lat = Math.max(-89.9, Math.min(89.9, num(sol.params, "lat", 55.75)));
    const lon = Math.max(-180, Math.min(180, num(sol.params, "lon", 37.62)));
    const offsetOn = clampOffset(num(sol.params, "offsetOn", num(sol.params, "offsetMin", -15)));
    const offsetOff = clampOffset(num(sol.params, "offsetOff", 15));
    const zenith = String(sol.params?.event || "sunset").toLowerCase() === "dusk" ? 96 : 90.833;
    const setMin = deskSunLocalMinutes(lat, lon, y, mo, d, false, zenith, tz);
    const riseMin = deskSunLocalMinutes(lat, lon, y, mo, d, true, zenith, tz);
    if (setMin == null || riseMin == null) continue;
    const onMin = wrapMin(setMin + offsetOn);
    const offMin = wrapMin(riseMin + offsetOff);
    const id = String(sol.id || "");
    const night = nightLoads(sol, targets);
    const nightMin =
      Math.max(0, Math.min(23, Math.round(num(sol.params, "nightHh", 0)))) * 60 +
      Math.max(0, Math.min(59, Math.round(num(sol.params, "nightMm", 0))));
    const sk = id + ":sched:" + day;
    const watch = "watch:" + day + ":" + Math.floor(nowMin / 15);
    if (stamps.get(sk) !== day || stamps.get(id + ":w") !== watch) {
      stamps.set(sk, day);
      stamps.set(id + ":w", watch);
      console.log(
        "[desk-astro] armed " +
          id +
          " n=" +
          targets.length +
          " on=" +
          deskMinClock(onMin) +
          " off=" +
          deskMinClock(offMin) +
          " now=" +
          deskMinClock(nowMin),
      );
    }
    const note = (kind, fan) => {
      console.log(
        "[desk-astro] " +
          kind +
          " " +
          id +
          " n=" +
          fan.n +
          " mqtt=" +
          fan.mqtt +
          " on=" +
          deskMinClock(onMin) +
          " off=" +
          deskMinClock(offMin) +
          " now=" +
          deskMinClock(nowMin),
      );
      if (fan.n && !fan.mqtt) console.warn("[desk-astro] MQTT не подключен, реле не трогали");
    };
    const onDue = nowMin >= onMin;
    const offDue = nowMin >= offMin && nowMin < onMin;
    const nightDue = night.length > 0 && nowMin >= nightMin && !offDue;
    const within = (eventMin) => {
      const d = (nowMin - eventMin + 1440) % 1440;
      return d <= 30;
    };
    const born = opts.startedAt instanceof Date ? opts.startedAt.getTime() : loopBorn;
    const bootCatchUp = born > 0 && now.getTime() - born < 15 * 60 * 1000;
    if (onDue) {
      const k = id + ":on:" + day;
      if (stamps.get(k) !== day) {
        if (within(onMin) || (bootCatchUp && !offDue)) {
          const fan = await fanOut(publish, targets, true);
          if (fan.mqtt || !fan.n) stamps.set(k, day);
          note(bootCatchUp && !within(onMin) ? "on-late" : "on", fan);
          if (fan.mqtt) fired.push("on");
        }
      }
    }
    if (offDue) {
      const k = id + ":off:" + day;
      if (stamps.get(k) !== day) {
        stamps.set(k, day);
        if (within(offMin)) {
          note("off", await fanOut(publish, targets, false));
          fired.push("off");
        }
      }
    }
    if (nightDue) {
      const k = id + ":n:" + day;
      if (stamps.get(k) !== day) {
        stamps.set(k, day);
        if (within(nightMin)) {
          note("night", await fanOut(publish, night, false));
          fired.push("night");
        }
      }
    }
  }
  return fired;
}

export function startDeskAstroLoop(publish, opts = {}) {
  if (loopStarted || typeof publish !== "function") return;
  loopStarted = true;
  const quietMs = Math.max(0, Number(opts.quietMs ?? 0) || 0);
  const firstMs = Math.max(8_000, quietMs + 5_000);
  console.log("[desk-astro] loop start quiet=" + quietMs + "ms first=" + firstMs + "ms");
  const go = () => {
    runDeskAstroTick(publish).catch((e) => console.warn("[desk-astro]", e?.message || e));
  };
  setTimeout(() => {
    loopBorn = Date.now();
    go();
    setInterval(go, 60_000);
  }, firstMs);
}

/** Метка на диске. defineRule нет: реле пишет агент по MQTT. */
export function emitDeskAstro(sol) {
  if (!isDeskAstroSolution(sol)) return "";
  const targets = (sol.targets || []).filter((t) => pathOf(t));
  if (!targets.length) return "";
  const id = String(sol.id || "").trim();
  return (
    "// astro в агенте, не defineRule (preventsyield на WB 8)\n" +
    "// каждую минуту NOAA → MQTT /devices/…/controls/…/on\n" +
    (id ? "// карточка " + id + "\n" : "")
  );
}
