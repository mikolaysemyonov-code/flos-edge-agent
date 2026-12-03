/**
 * Расписание со стола → defineRule({ cron: "m h * * *" }).
 * Время контроллера (Wirenboard); сумерки/рассвет — фиксированные часы, не астрономия.
 */
import { physPath } from "./runtime-desk-pour-core.mjs";

const CRON_ON = new Set([
  "cron_presence_on",
  "outdoor_dusk_on",
  "anti_ice_cron_on",
]);
const CRON_OFF = new Set([
  "cron_all_off",
  "outdoor_dawn_off",
  "anti_ice_cron_off",
]);
const CRON_CURTAIN_CLOSE = new Set(["rollers_evening", "curtain_dusk_close"]);
const CRON_CURTAIN_OPEN = new Set(["curtain_dawn_open"]);

export const DESK_CRON_IDS = new Set([
  ...CRON_ON,
  ...CRON_OFF,
  ...CRON_CURTAIN_CLOSE,
  ...CRON_CURTAIN_OPEN,
]);

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

function num(params, key, fallback) {
  const n = Number(params?.[key]);
  return Number.isFinite(n) ? n : fallback;
}

/** @returns {string} five-field cron */
export function deskCronExpr(params, defHh, defMm) {
  const hh = Math.max(0, Math.min(23, Math.round(num(params, "hh", defHh))));
  const mm = Math.max(0, Math.min(59, Math.round(num(params, "mm", defMm))));
  return `${mm} ${hh} * * *`;
}

function defaultsFor(sid) {
  if (sid === "cron_all_off") return { hh: 23, mm: 0, level: 0 };
  if (sid === "cron_presence_on") return { hh: 19, mm: 30, level: 80 };
  if (sid === "outdoor_dusk_on") return { hh: 20, mm: 0, level: 100 };
  if (sid === "outdoor_dawn_off") return { hh: 7, mm: 0, level: 0 };
  if (sid === "anti_ice_cron_on") return { hh: 22, mm: 0, level: 100 };
  if (sid === "anti_ice_cron_off") return { hh: 8, mm: 0, level: 0 };
  if (sid === "rollers_evening" || sid === "curtain_dusk_close") return { hh: 21, mm: 0 };
  if (sid === "curtain_dawn_open") return { hh: 8, mm: 0 };
  return { hh: 12, mm: 0, level: 100 };
}

export function deskCronKind(sid, params) {
  const d = defaultsFor(sid);
  const cron = deskCronExpr(params || {}, d.hh, d.mm);
  if (CRON_CURTAIN_CLOSE.has(sid)) return { cron, kind: "close", level: 0 };
  if (CRON_CURTAIN_OPEN.has(sid)) return { cron, kind: "open", level: 100 };
  if (CRON_OFF.has(sid)) return { cron, kind: "level", level: 0 };
  return { cron, kind: "level", level: num(params, "level", d.level ?? 100) };
}

export function isDeskCronSolution(sol) {
  return DESK_CRON_IDS.has(String(sol?.solutionId || ""));
}

export function emitDeskCron(sol) {
  const sid = String(sol?.solutionId || "");
  if (!DESK_CRON_IDS.has(sid)) return "";
  const loads = (sol.targets || []).map(pathOf).filter(Boolean);
  if (!loads.length) return "";
  const plan = deskCronKind(sid, sol.params || {});
  return (
    "// cron в агенте, не defineRule на щите\n" +
    "// " +
    plan.cron +
    " " +
    plan.kind +
    "\n" +
    loads.map((p) => "// load " + p).join("\n") +
    "\n"
  );
}
