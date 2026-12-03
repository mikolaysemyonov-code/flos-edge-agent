/**
 * Климат со стола: в rules только stub. Bang-bang — агент.
 * Уставка — ячейка form_logic_os (HA / щит), не generic_thermostat на то же K.
 */
import { liveDeskDeviceKey } from "./runtime-desk-rules-marks.mjs";
import { deskThermostatCellId, isDeskHeatThermostat } from "./runtime-desk-pour-thermostat.mjs";
import { readDeskDocument } from "./runtime-desk-marking.mjs";

export const DESK_CLIMATE_IDS = new Set([
  "vent_humidity",
  "vent_humidity_motion",
  "vent_co2",
  "vent_diy_vav",
  "humidifier_low",
  "warm_floor_comfort",
  "warm_floor_electric_comfort",
  "warm_floor_water_comfort",
  "ac_cool_comfort",
  "ac_window_off",
  "thermostat_simple_vd",
  "radiator_comfort",
  "weather_climate_link",
]);

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return liveDeskDeviceKey(c.deviceTopicKey) + "/" + String(c.controlId).trim();
}

function mqttCtl(path) {
  const i = String(path || "").indexOf("/");
  if (i <= 0) return "";
  return "/devices/" + path.slice(0, i) + "/controls/" + path.slice(i + 1);
}

function num(params, key, fallback) {
  const n = Number(params?.[key]);
  return Number.isFinite(n) ? n : fallback;
}

function modeOf(sid) {
  if (sid === "ac_window_off") return "window";
  if (/warm_floor|thermostat|radiator/.test(sid)) return "lte";
  if (sid === "humidifier_low") return "range";
  if (sid === "vent_humidity_motion") return "hum_motion";
  return "gte";
}

function isHeat(sid) {
  return /warm_floor|thermostat|radiator/.test(sid);
}

function invertOf(sid, params) {
  return isHeat(sid) && /^(no|open)$/i.test(String(params?.polarity || "nc").trim());
}

function gteBand(sid, p) {
  const defOn = sid === "vent_co2" || sid === "vent_diy_vav" ? 1000 : sid === "ac_cool_comfort" ? 25 : sid === "weather_climate_link" ? 24 : 70;
  const defOff = sid === "vent_co2" || sid === "vent_diy_vav" ? 800 : sid === "ac_cool_comfort" ? 24 : sid === "weather_climate_link" ? 23 : 65;
  if (p.on != null || p.off != null) {
    const on = num(p, "on", defOn);
    let off = num(p, "off", defOff);
    if (off >= on) off = on - (sid.includes("co2") || sid === "vent_diy_vav" ? 50 : 1);
    return { on, off };
  }
  const thr = num(p, "thr", defOn);
  const h = Math.max(0.1, num(p, "hyst", sid.includes("co2") || sid === "vent_diy_vav" ? 200 : 5));
  return { on: thr, off: thr - h };
}

function loadsOf(sol) {
  return (sol.targets || []).map(pathOf).filter(Boolean).map((p) => {
    const i = p.indexOf("/");
    return { path: p, dev: p.slice(0, i), name: p.slice(i + 1), topic: mqttCtl(p) };
  });
}

export function isDeskClimateSolution(sol) {
  return DESK_CLIMATE_IDS.has(String(sol?.solutionId || ""));
}

export function climateBinding(sol) {
  const sid = String(sol?.solutionId || "");
  if (!DESK_CLIMATE_IDS.has(sid)) return null;
  const sensor = pathOf(sol.trigger);
  const loads = loadsOf(sol);
  if (!sensor || !loads.length) return null;
  const p = sol.params || {};
  const heatVd = isDeskHeatThermostat(sol);
  const th = heatVd ? deskThermostatCellId(sol) : "";
  const band = gteBand(sid, p);
  return {
    id: String(sol.id || ""),
    sid,
    sensor: mqttCtl(sensor),
    aux: mqttCtl(pathOf(sol.aux)),
    loads,
    mode: modeOf(sid),
    invert: invertOf(sid, p),
    minOnMs: num(p, "minOn", /vent_|ac_|humidifier/.test(sid) ? 180 : 60) * 1000,
    minOffMs: num(p, "minOff", /vent_|ac_|humidifier/.test(sid) ? 180 : 60) * 1000,
    staleMs: isHeat(sid) ? num(p, "staleSec", 900) * 1000 : 0,
    thr: num(p, "thr", 22),
    hyst: Math.max(0.1, num(p, "hyst", 1)),
    on: band.on,
    off: band.off,
    lo: num(p, "lo", 40),
    hi: num(p, "hi", 55),
    motionHoldMs: Math.max(0, num(p, "motionHold", 300)) * 1000,
    thCell: th,
    enCell: th ? th + "_en" : "",
  };
}

export function listDeskClimateBindings(solutions) {
  const list = Array.isArray(solutions) ? solutions : readDeskDocument().solutions || [];
  return list.map(climateBinding).filter(Boolean);
}

export function emitDeskClimate(sol) {
  const b = climateBinding(sol);
  if (!b) return "";
  return (
    "// климат в агенте, не setInterval в wb-rules\n" +
    "// " +
    b.sid +
    " " +
    b.sensor.replace("/devices/", "").replace("/controls/", "/") +
    "\n" +
    (b.thCell ? "// уставка form_logic_os/" + b.thCell + " (HA пишет, агент греет)\n" : "") +
    (b.invert ? "// NO: греть = реле OFF\n" : "") +
    b.loads.map((l) => "// load " + l.dev + "/" + l.name).join("\n") +
    "\n"
  );
}
