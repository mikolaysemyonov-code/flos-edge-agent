/**
 * Уровень нагрузки → MQTT. LED/DALI в form_logic_os, реле на железо.
 * Пачка сцены/мастера — очередь, не одновременный RS-485.
 */
import { cellId, virtCell } from "./runtime-desk-pour-core.mjs";
import { parseDaliMqttId } from "./runtime-desk-dali.mjs";

let gapMs = Number(process.env.FLOS_DESK_BUS_GAP_MS ?? (process.env.VITEST ? 0 : 15));
let burst = Math.max(1, Number(process.env.FLOS_DESK_BUS_BURST ?? 8) || 8);
const q = [];
let pumping = false;

export function setDeskBusGapMs(n) {
  gapMs = Math.max(0, Number(n) || 0);
}

export function resetDeskBus() {
  q.length = 0;
  pumping = false;
}

function enqueue(pub, topic, payload, retain) {
  if (typeof pub !== "function") return;
  if (gapMs <= 0) {
    pub(topic, payload, retain);
    return;
  }
  q.push({ pub, topic, payload, retain });
  if (pumping) return;
  pumping = true;
  const drain = () => {
    let n = 0;
    while (n < burst && q.length) {
      const x = q.shift();
      x.pub(x.topic, x.payload, x.retain);
      n += 1;
    }
    if (!q.length) {
      pumping = false;
      return;
    }
    setTimeout(drain, gapMs);
  };
  setTimeout(drain, 0);
}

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
  const send = (topic, payload) => enqueue(pub, topic, payload, false);
  const n = Math.max(0, Math.min(100, Number(pct) || 0));
  const p = String(path || "");
  if (/\/Channel \d+$/i.test(p)) {
    const cell = virtCell(p);
    const bri = p.replace(/(Channel \d+)$/i, "$1 Brightness");
    if (n <= 0) {
      if (cell) send(flosOn(cell), "0");
      send(pathToOn(p), "0");
      return;
    }
    if (cell) {
      send(flosOn(cell + "_bri"), String(n));
      send(flosOn(cell), "1");
    }
    send(pathToOn(bri), String(n));
    send(pathToOn(p), "1");
    return;
  }
  const mqtt = p.replace(/\/wanted_level$/i, "");
  const dali = parseDaliMqttId(mqtt);
  if (dali && /\/wanted_level$/i.test(p)) {
    const cell = cellId(dali.gateway, dali.channelId);
    if (n <= 0) {
      send(flosOn(cell), "0");
      return;
    }
    send(flosOn(cell + "_bri"), String(n));
    send(flosOn(cell), "1");
    return;
  }
  send(pathToOn(p), n <= 0 ? "0" : "1");
}
