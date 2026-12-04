/**
 * Сцены / шторы / охрана: в rules stub, исполнение в агенте.
 */
import { deskButtonCounter } from "./runtime-desk-marking.mjs";
import { physPath } from "./runtime-desk-pour-core.mjs";
import { liveDeskDeviceKey } from "./runtime-desk-rules-marks.mjs";

export const SCENE_LEVEL = {
  scene_away: 0,
  scene_vacation: 0,
  scene_good_night: 0,
  scene_day: 0,
  scene_come_home: 100,
  scene_home: 100,
  scene_morning: 80,
  scene_evening: 60,
  scene_cinema: 15,
  scene_dinner: 40,
  scene_kids_night: 5,
  scene_guests: 100,
  scene_work: 100,
  scene_relax: 25,
  light_scene_on: 100,
};

export const DESK_SCENE_IDS = new Set([
  ...Object.keys(SCENE_LEVEL),
  "curtain_button_toggle",
  "curtain_button_open",
  "curtain_button_close",
  "curtain_button_stop",
  "gate_button_open",
  "gate_button_close",
  "gate_button_stop",
  "leak_close_valves",
  "siren_motion",
  "lock_button_set",
]);

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

function pressKind(sol) {
  const p = String(sol?.params?.press || (sol?.solutionId === "curtain_button_toggle" ? "double" : "single")).toLowerCase();
  if (p === "double") return "Double";
  if (p === "long") return "Long";
  if (p === "shortlong") return "Shortlong";
  return "Short";
}

function triggerWhen(trig, kind) {
  const dev = liveDeskDeviceKey(trig?.deviceTopicKey);
  const cid = deskButtonCounter(trig?.controlId, kind || "Short", dev);
  if (!dev || !cid) return "";
  return dev + "/" + cid;
}

function emitStub(sol, when) {
  const loads = (sol.targets || []).map(pathOf).filter(Boolean);
  if (!when || !loads.length) return "";
  return (
    "// сцена в агенте, не defineRule\n" +
    "// " +
    String(sol.solutionId || "") +
    " " +
    when +
    "\n" +
    loads.map((p) => "// load " + p).join("\n") +
    "\n"
  );
}

export function isDeskSceneSolution(sol) {
  return DESK_SCENE_IDS.has(String(sol?.solutionId || ""));
}

export function emitDeskScene(sol) {
  const sid = String(sol?.solutionId || "");
  if (!DESK_SCENE_IDS.has(sid)) return "";
  if (sid === "curtain_button_toggle") {
    const when = triggerWhen(sol.trigger, pressKind(sol));
    const loads = (sol.targets || []).map(pathOf).filter(Boolean);
    if (!when || !loads.length) return "";
    return (
      "// штора в агенте, не defineRule (Open+Close / preventsyield)\n" +
      "// дабл → один MQTT Open или Close\n" +
      (sol.id ? "// карточка " + sol.id + "\n" : "") +
      "// when " +
      when +
      "\n" +
      loads.map((p) => "// load " + p).join("\n") +
      "\n"
    );
  }
  if (sid === "leak_close_valves" || sid === "siren_motion") return emitStub(sol, pathOf(sol.trigger));
  return emitStub(sol, triggerWhen(sol.trigger, pressKind(sol)));
}
