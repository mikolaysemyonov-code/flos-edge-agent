/**
 * Прозвонка с стола: вкл/выкл/импульс нагрузки + live входа (MCM8 / WD14 / GPIO).
 * Локальный MQTT на щите — без облака.
 */
import mqtt from "mqtt";
import { deskPhysPath, isDaliActuateId, isDaliChannelId } from "./runtime-desk-dali.mjs";

function brokerUrl() {
  const host = (
    process.env.FLOS_MQTT_MIRROR_HOST ||
    process.env.REACTOR_MQTT_MIRROR_HOST ||
    "127.0.0.1"
  ).trim();
  const port = Number(process.env.FLOS_MQTT_MIRROR_PORT || process.env.REACTOR_MQTT_MIRROR_PORT || 1883) || 1883;
  return `mqtt://${host}:${port}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function cleanKey(raw) {
  const s = String(raw ?? "").trim();
  if (!s || /\/devices\//i.test(s) || s.length > 80) return "";
  return s;
}

function cleanControl(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 64 || /\/devices\//i.test(s)) return "";
  return s;
}

/** Реле / LED Channel — switch 0/1; DALI wanted_level — 0…100%. */
export function deskActuatePayloads(deviceTopicKey, controlId) {
  const key = String(deviceTopicKey || "").toLowerCase();
  const cid = String(controlId || "");
  if (isDaliActuateId(cid) || isDaliChannelId(cid) || /wanted_level/i.test(cid)) {
    return { on: "100", off: "0", pulseMs: 2200, kind: "dali" };
  }
  if (/dali|mdali|mao/i.test(key) || /actual_level|brightness/i.test(cid)) {
    return { on: "100", off: "0", pulseMs: 2200, kind: "level" };
  }
  // WB-LED часто с плавным Auto-Change — короткий pulse не успевает разгореться.
  if (/led|ampled/i.test(key) || /^Channel\s+\d+/i.test(cid) || /^CCT/i.test(cid) || /^RGB/i.test(cid)) {
    return { on: "1", off: "0", pulseMs: 2200, kind: "led_switch", brightness: "100" };
  }
  return { on: "1", off: "0", pulseMs: 800, kind: "relay" };
}

/** Канал без яркости зажигает лампу на 1%. Яркость пишем до ключа и ещё раз после. */
export function deskActuateWrites(deviceTopicKey, controlId, desired, extra = {}) {
  const pay = deskActuatePayloads(deviceTopicKey, controlId);
  const off = desired === "off";
  if (isDaliActuateId(controlId) || isDaliChannelId(controlId) || pay.kind === "dali") {
    const phys = deskPhysPath(deviceTopicKey, controlId);
    const slash = phys.indexOf("/");
    const dev = slash > 0 ? phys.slice(0, slash) : deviceTopicKey;
    const ctl = slash > 0 ? phys.slice(slash + 1) : "wanted_level";
    if (desired === "level") {
      const n = Math.max(0, Math.min(100, Number(extra.level)));
      const payload = Number.isFinite(n) ? String(n) : "0";
      return [{ topic: `/devices/${dev}/controls/${ctl}`, payload }];
    }
    if (desired === "temp") {
      const n = Math.max(153, Math.min(1000, Number(extra.temp)));
      const tempCtl = String(extra.tempControl || "wanted_colour_temperature").trim() || "wanted_colour_temperature";
      return [{ topic: `/devices/${dev}/controls/${tempCtl}`, payload: String(Number.isFinite(n) ? n : 370) }];
    }
    return [{ topic: `/devices/${dev}/controls/${ctl}`, payload: off ? pay.off : pay.on }];
  }
  const base = `/devices/${deviceTopicKey}/controls/${controlId}`;
  const writes = [];
  const level = { topic: `${base} Brightness`, payload: off ? "0" : pay.brightness || "100" };
  const led =
    pay.kind === "led_switch" &&
    (/^Channel\s+\d+$/i.test(String(controlId || "")) || /^(CCT|RGB)\d+$/i.test(String(controlId || "")));
  if (led) writes.push(level);
  writes.push({ topic: base, payload: off ? pay.off : pay.on });
  if (led) writes.push(level);
  return writes;
}

export function isDeskInputControl(controlId, deviceTopicKey) {
  const c = String(controlId || "").trim();
  const key = String(deviceTopicKey || "").toLowerCase();
  if (/^Input\s+/i.test(c)) return true;
  if (/^EXT\d+_IN/i.test(c) || /^[A-D]\d+_IN/i.test(c)) return true;
  if (/mcm|wd14|mdi|gpio/i.test(key) && !/^K\d+$/i.test(c) && !/^Channel\s+/i.test(c)) {
    if (/^IN/i.test(c) || /_IN/i.test(c)) return true;
  }
  return false;
}

export function deskInputClosed(lastValue) {
  if (lastValue === 1 || lastValue === true || lastValue === "1" || lastValue === "on" || lastValue === "true") return true;
  return false;
}

async function publishWrites(writes) {
  const client = mqtt.connect(brokerUrl(), {
    connectTimeout: 4_000,
    reconnectPeriod: 0,
    protocolVersion: 4,
    clean: true,
  });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("mqtt_connect_timeout")), 5_000);
      client.on("error", (err) => {
        clearTimeout(t);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
      client.on("connect", () => {
        clearTimeout(t);
        resolve();
      });
    });
    for (const w of writes) {
      const withSlash = w.topic.startsWith("/") ? w.topic : `/${w.topic}`;
      const cmd = withSlash.endsWith("/on") ? withSlash : `${withSlash.replace(/\/+$/, "")}/on`;
      const bare = cmd.replace(/^\//, "");
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`puback timeout: ${cmd}`)), 4_000);
        client.publish(cmd, w.payload, { qos: 1, retain: false }, (err) => {
          clearTimeout(t);
          if (err) reject(err);
          else resolve();
        });
      });
      if (bare !== cmd) {
        try {
          await new Promise((resolve, reject) => {
            client.publish(bare, w.payload, { qos: 0, retain: false }, (err) => {
              if (err) reject(err);
              else resolve();
            });
          });
        } catch {
          /* optional */
        }
      }
    }
    return { ok: true };
  } finally {
    try {
      client.end(true);
    } catch {
      /* ignore */
    }
  }
}

/**
 * @param {{ deviceTopicKey: string, controlId: string, desired?: 'on'|'off'|'pulse' }} input
 */
export async function actuateDeskChannel(input) {
  const deviceTopicKey = cleanKey(input?.deviceTopicKey);
  const controlId = cleanControl(input?.controlId);
  if (!deviceTopicKey || !controlId) return { ok: false, error: "need_contact" };
  if (isDeskInputControl(controlId, deviceTopicKey)) {
    return { ok: false, error: "input_not_actuatable" };
  }
  const desired = /^(on|off|pulse|level|temp)$/i.test(String(input?.desired || ""))
    ? String(input.desired).toLowerCase()
    : "pulse";
  const pay = deskActuatePayloads(deviceTopicKey, controlId);
  const writesFor = (want) => deskActuateWrites(deviceTopicKey, controlId, want, input);
  if (desired === "level" || desired === "temp") {
    const pub = await publishWrites(writesFor(desired));
    return {
      ...pub,
      desired,
      kind: pay.kind,
      value: desired === "level" ? String(input?.level ?? "") : String(input?.temp ?? ""),
    };
  }
  if (desired === "on") {
    const pub = await publishWrites(writesFor("on"));
    return { ...pub, desired: "on", kind: pay.kind, value: pay.on };
  }
  if (desired === "off") {
    const pub = await publishWrites(writesFor("off"));
    return { ...pub, desired: "off", kind: pay.kind, value: pay.off };
  }
  const onPub = await publishWrites(writesFor("on"));
  if (!onPub.ok) return { ...onPub, desired: "pulse", kind: pay.kind };
  await sleep(pay.pulseMs);
  const offPub = await publishWrites(writesFor("off"));
  return {
    ok: Boolean(offPub.ok),
    desired: "pulse",
    kind: pay.kind,
    pulseMs: pay.pulseMs,
    error: offPub.error,
  };
}
