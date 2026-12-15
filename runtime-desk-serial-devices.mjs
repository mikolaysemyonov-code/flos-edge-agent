/**
 * Устройства из wb-mqtt-serial.conf → MQTT deviceTopicKey.
 * После удаления slave из conf процесс может ещё слать призрак — HA/заливка
 * не должны заново цеплять такие ключи.
 */
import fs from "node:fs";

const TYPE_PREFIX = {
  "WB-MR6CU": "wb-mr6cu",
  "WB-MR6C": "wb-mr6c",
  "WB-MR3": "wb-mr3",
  "WB-MRWM2": "wb-mrwm2",
  "WB-MCM8": "wb-mcm8",
  "WB-MCM16": "wb-mcm16",
  "WB-MCM24": "wb-mcm24",
  "WB-LED": "wb-led",
  "WB-LED-since-fw-3.8": "wb-led",
  "WB-DALI": "wb-dali",
  "WB-MDALI": "wb-mdali",
  "WB-MDALI-3": "wb-mdali-3",
};

export function serialDeviceTypePrefix(deviceType) {
  const t = String(deviceType || "").trim();
  if (!t) return "";
  if (TYPE_PREFIX[t]) return TYPE_PREFIX[t];
  const loose = /^WB-LED/i.test(t) ? "wb-led" : "";
  if (loose) return loose;
  const m = /^WB-([A-Z0-9-]+)/i.exec(t);
  return m ? `wb-${m[1].toLowerCase()}` : "";
}

export function serialSlaveDeviceKey(deviceType, slaveId) {
  const prefix = serialDeviceTypePrefix(deviceType);
  const sid = String(slaveId ?? "").trim();
  if (!prefix || !sid || sid.includes(":")) return "";
  if (!/^\d+$/.test(sid)) return "";
  return `${prefix}_${Number(sid)}`;
}

/** Точный ключ wb-mr6cu_7, не подстрока в wb-mr6cu_71. */
export function isExactSerialDeviceKey(haystack, key) {
  const k = String(key || "").trim();
  if (!k) return false;
  const re = new RegExp(`(?:^|[^\\w-])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^\\w-])`);
  return re.test(String(haystack || ""));
}

export function listSerialDeviceKeysFromConf(src) {
  let conf;
  try {
    conf = typeof src === "string" ? JSON.parse(src) : src;
  } catch {
    return [];
  }
  const out = new Set();
  for (const port of conf?.ports || []) {
    if (port && port.enabled === false) continue;
    for (const d of port?.devices || []) {
      if (d && d.enabled === false) continue;
      const key = serialSlaveDeviceKey(d?.device_type, d?.slave_id);
      if (key) out.add(key);
    }
  }
  return [...out];
}

export function loadSerialDeviceKeySet(confPath) {
  const extra = String(confPath || process.env.FLOS_WB_SERIAL_CONF || "").trim();
  const paths = [
    extra,
    "/etc/wb-mqtt-serial.conf",
    "/mnt/data/etc/wb-mqtt-serial.conf",
    "/proc/1/root/etc/wb-mqtt-serial.conf",
    "/proc/1/root/mnt/data/etc/wb-mqtt-serial.conf",
  ].filter(Boolean);
  for (const p of paths) {
    try {
      const src = fs.readFileSync(p, "utf8");
      if (src.trim()) return new Set(listSerialDeviceKeysFromConf(src));
    } catch {
      /* next path */
    }
  }
  return null;
}

/** RS/модульные ключи, которые без строки в serial conf — призрак. DALI virt/group не трогаем. */
export function isOrphanSerialDeviceKey(deviceTopicKey, allow) {
  if (!allow || !(allow instanceof Set)) return false;
  const key = String(deviceTopicKey || "").trim().toLowerCase();
  if (!key) return false;
  if (/_bus_\d+_group_\d+$/i.test(key) || /_bus_\d+$/i.test(key)) return false;
  const m = /^(wb-(?:mr6cu|mr6c|mr3|mrwm2|mcm8|mcm16|mcm24|led|ampled|dali|mdali|mdali-3))_(\d+)/i.exec(key);
  if (!m) return false;
  const base = m[1] + "_" + Number(m[2]);
  return !allow.has(base) && !allow.has(key);
}
