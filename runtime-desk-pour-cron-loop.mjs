/**
 * Расписание стола в агенте. cron wb-rules на 1 ГБ не льём.
 */
import { physPath } from "./runtime-desk-pour-core.mjs";
import { readDeskDocument } from "./runtime-desk-marking.mjs";
import { DESK_CRON_IDS, deskCronKind } from "./runtime-desk-pour-cron.mjs";
import { pathToOn, publishLoadLevel } from "./runtime-desk-pour-virt-mqtt.mjs";

const fired = new Map();
let publishFn = null;
let started = false;
let timer = null;

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

function curtainPath(p, kind) {
  if (kind === "close" && / Open$/i.test(p)) return p.replace(/ Open$/i, " Close");
  if (kind === "open" && / Close$/i.test(p)) return p.replace(/ Close$/i, " Open");
  return p;
}

export function listDeskCronBindings(solutions) {
  const list = Array.isArray(solutions) ? solutions : readDeskDocument().solutions || [];
  const out = [];
  for (const sol of list) {
    const sid = String(sol?.solutionId || "");
    if (!DESK_CRON_IDS.has(sid)) continue;
    const loads = (sol.targets || []).map(pathOf).filter(Boolean);
    if (!loads.length) continue;
    const plan = deskCronKind(sid, sol.params || {});
    out.push({ id: String(sol.id || ""), sid, loads, ...plan });
  }
  return out;
}

function keyNow(now) {
  const d = now instanceof Date ? now : new Date(now);
  return d.getFullYear() + "-" + d.getMonth() + "-" + d.getDate() + " " + d.getHours() + ":" + d.getMinutes();
}

function cronMatch(expr, now) {
  const parts = String(expr || "").split(/\s+/);
  if (parts.length < 2) return false;
  const d = now instanceof Date ? now : new Date(now);
  return Number(parts[0]) === d.getMinutes() && Number(parts[1]) === d.getHours();
}

export function tickDeskCron(now, publish, opts = {}) {
  const pub = typeof publish === "function" ? publish : publishFn;
  if (typeof pub !== "function") return [];
  const stamp = keyNow(now);
  const hit = [];
  for (const b of listDeskCronBindings(opts.solutions)) {
    if (!cronMatch(b.cron, now)) continue;
    const k = b.id + "@" + stamp;
    if (fired.get(b.id) === stamp) continue;
    fired.set(b.id, stamp);
    if (b.kind === "open" || b.kind === "close") {
      for (const p of b.loads) pub(pathToOn(curtainPath(p, b.kind)), "1", false);
    } else {
      for (const p of b.loads) publishLoadLevel(p, b.level, pub);
    }
    hit.push("cron:" + b.id);
  }
  return hit;
}

export function resetDeskCronState() {
  fired.clear();
}

export function startDeskCronLoop(publish) {
  if (started || typeof publish !== "function") return;
  started = true;
  publishFn = publish;
  timer = setInterval(() => tickDeskCron(new Date(), publishFn), 20_000);
  console.log("[desk-cron] loop start");
}
