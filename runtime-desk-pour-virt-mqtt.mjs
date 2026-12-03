/**
 * Уровень нагрузки → MQTT. LED/DALI в form_logic_os, реле на железо.
 */
import { cellId, virtCell } from "./runtime-desk-pour-core.mjs";
import { parseDaliMqttId } from "./runtime-desk-dali.mjs";

export function pathToOn(path) {
  const p = String(path || "");
  const i = p.indexOf("/");
  if (i <= 0) return "";
  return "/devices/" + p.slice(0, i) + "/controls/" + p.slice(i + 1) + "/on";
}

export function flosOn(cell) {
  return "/devices/form_logic_os/controls/" + cell + "/on";
}

export function publishLoadLevel(path, pct, pub) {
  if (typeof pub !== "function") return;
  const n = Math.max(0, Math.min(100, Number(pct) || 0));
  const p = String(path || "");
  if (/\/Channel \d+$/i.test(p)) {
    const cell = virtCell(p);
    if (!cell) return;
    if (n <= 0) {
      pub(flosOn(cell), "0", false);
      return;
    }
    pub(flosOn(cell + "_bri"), String(n), false);
    pub(flosOn(cell), "1", false);
    return;
  }
  const mqtt = p.replace(/\/wanted_level$/i, "");
  const dali = parseDaliMqttId(mqtt);
  if (dali && /\/wanted_level$/i.test(p)) {
    const cell = cellId(dali.gateway, dali.channelId);
    if (n <= 0) {
      pub(flosOn(cell), "0", false);
      return;
    }
    pub(flosOn(cell + "_bri"), String(n), false);
    pub(flosOn(cell), "1", false);
    return;
  }
  pub(pathToOn(p), n <= 0 ? "0" : "1", false);
}
