/**
 * Ворота на щит: то, что уже роняло WB7 (таймер в rules, Open+Close в одном then).
 * Белый список: в 40_rules_user только тонкие кнопки; остальное — stub агента или отказ.
 */
import { DESK_CLIMATE_IDS } from "./runtime-desk-pour-climate.mjs";
import { DESK_CRON_IDS } from "./runtime-desk-pour-cron.mjs";
import { DESK_SCENE_IDS } from "./runtime-desk-pour-scenes.mjs";
import { DESK_OCCUPANCY_IDS } from "./runtime-desk-pour-occupancy.mjs";
import { DESK_AUDIO_IDS } from "./runtime-desk-pour-audio.mjs";
import { DESK_MASTER_IDS } from "./runtime-desk-pour-master.mjs";
import { isOrphanSerialDeviceKey, loadSerialDeviceKeySet } from "./runtime-desk-serial-devices.mjs";
export const DESK_WB_RULES_POUR_IDS = new Set(["light_button_toggle", "socket_button_toggle"]);

export const DESK_AGENT_STUB_POUR_IDS = new Set([
  "scene_astro_on",
  "light_dim_hold_mcm",
  "light_cct_hold",
  ...DESK_CLIMATE_IDS,
  ...DESK_CRON_IDS,
  ...DESK_SCENE_IDS,
  ...DESK_OCCUPANCY_IDS,
  ...DESK_AUDIO_IDS,
  ...DESK_MASTER_IDS,
]);

export function lintDeskPourSolutions(sols) {
  const errors = [];
  const serialKeys = loadSerialDeviceKeySet();
  for (const sol of sols || []) {
    const sid = String(sol?.solutionId || "").trim();
    if (!sid) continue;
    for (const t of sol?.targets || []) {
      const key = String(t?.deviceTopicKey || "").trim();
      if (isOrphanSerialDeviceKey(key, serialKeys)) {
        errors.push("нагрузка без serial: " + key + " (" + sid + ")");
      }
    }
    if (DESK_WB_RULES_POUR_IDS.has(sid) || DESK_AGENT_STUB_POUR_IDS.has(sid)) continue;
    errors.push("не в белом списке: " + sid);
  }
  return { ok: errors.length === 0, errors };
}

export function lintDeskUserJs(js) {
  const src = String(js || "");
  const errors = [];
  if (/\bsetInterval\s*\(/.test(src)) errors.push("setInterval в wb-rules");
  if (/try\s*\{[\s\S]{0,240}defineRule\s*\(/.test(src)) errors.push("try вокруг defineRule");
  const actuators = src.match(/wbActuatorSet\s*\(/g) || [];
  const openClose = /Curtain\s+\d+\s+Open/i.test(src) && /Curtain\s+\d+\s+Close/i.test(src);
  if (actuators.length >= 2 && openClose) errors.push("Open и Close в одном then");
  return { ok: errors.length === 0, errors };
}

export function lintDeskPour(sols, js) {
  const a = lintDeskUserJs(js);
  const b = lintDeskPourSolutions(sols);
  return { ok: a.ok && b.ok, errors: [...a.errors, ...b.errors] };
}
