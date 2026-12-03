/**
 * Типовые со стола → defineRule в 40_rules_user.
 */
import { physPath, virtCell } from "./runtime-desk-pour-core.mjs";
import { deskButtonCounter, deskEmitRule } from "./runtime-desk-marking.mjs";
import { liveDeskDeviceKey } from "./runtime-desk-rules-marks.mjs";
import { emitDeskClimate, isDeskClimateSolution } from "./runtime-desk-pour-climate.mjs";
import { emitDeskAstro, emitDeskAstroHelper, isDeskAstroSolution } from "./runtime-desk-pour-astro.mjs";
import { emitDeskCron, isDeskCronSolution } from "./runtime-desk-pour-cron.mjs";
import { emitDeskLight, isDeskLightSolution } from "./runtime-desk-pour-light.mjs";
import { emitDeskScene, isDeskSceneSolution } from "./runtime-desk-pour-scenes.mjs";
import { emitDeskVavHelper, emitDeskVavSolution, isDeskVavSolution } from "./runtime-desk-pour-vav.mjs";
import { emitDeskAudio, isDeskAudioSolution } from "./runtime-desk-pour-audio.mjs";
import { lintDeskPour } from "./runtime-desk-pour-lint.mjs";

const DESK_PREFIX = "desk_sol_";
const SUPPORTED = new Set([
  "light_button_toggle",
  "light_all_off",
  "master_power_off_restore",
  "socket_button_toggle",
  "custom_control_task",
]);

function esc(s) {
  return JSON.stringify(String(s ?? ""));
}

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

function buttonWhen(trig, kind) {
  const dev = liveDeskDeviceKey(trig?.deviceTopicKey);
  const cid = deskButtonCounter(trig?.controlId, kind, dev);
  if (!dev || !cid) return "";
  return dev + "/" + cid;
}

function triggerWhen(trig) {
  return buttonWhen(trig, "Short");
}

function pressKind(sol) {
  const p = String(sol?.params?.press || "single").toLowerCase();
  if (p === "double") return "Double";
  if (p === "long") return "Long";
  if (p === "shortlong") return "Shortlong";
  return "Short";
}

function longWhen(trig) {
  return buttonWhen(trig, "Long");
}

const RULE_SUFFIXES = [
  "_offrestore",
  "_dim_stop",
  "_dim_up",
  "_dim_dn",
  "_ddim_stop",
  "_ddim_up",
  "_ddim_dn",
  "_cct_stop",
  "_cct_up",
  "_cct_dn",
  "_winoff",
  "_toggle",
  "_alloff",
  "_scene",
  "_vavz",
  "_vavf",
  "_stale",
  "_cron",
  "_astro",
  "_clim",
  "_curt",
  "_set",
  "_sec",
  "_on",
  "_audio",
];

/** desk_sol_<solutionId>_toggle → solutionId. Без суффикса — id целиком (дим). */
export function deskOwnerFromRuleName(ruleName) {
  const name = String(ruleName || "");
  if (!name.startsWith(DESK_PREFIX)) return "";
  const rest = name.slice(DESK_PREFIX.length);
  for (const suf of RULE_SUFFIXES) {
    if (rest.endsWith(suf) && rest.length > suf.length) return rest.slice(0, -suf.length);
  }
  return rest;
}

export function canonDeskSolutionId(solutionId) {
  return String(solutionId || "") === "scene_home" ? "scene_come_home" : String(solutionId || "");
}

function canonSol(sol) {
  if (!sol || typeof sol !== "object") return sol;
  const solutionId = canonDeskSolutionId(sol.solutionId);
  return solutionId === sol.solutionId ? sol : { ...sol, solutionId };
}

function ownedChunk(id, js) {
  const body = String(js || "").trim();
  const owner = String(id || "").trim();
  if (!body || !owner) return "";
  return `// desk_sol_owner:${owner}\n${body}\n// desk_sol_end:${owner}`;
}

function escapeReg(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function dropOwnerBlock(text, id) {
  const owner = escapeReg(id);
  let next = String(text || "").replace(
    new RegExp(`\\n*// desk_sol_owner:${owner}\\n[\\s\\S]*?// desk_sol_end:${owner}\\n?`, "g"),
    "\n",
  );
  next = next.replace(/defineRule\s*\(\s*['"](desk_sol_[^'"]+)['"][\s\S]*?(?=defineRule\s*\(|$)/g, (block, ruleName) =>
    deskOwnerFromRuleName(ruleName) === id ? "" : block,
  );
  const hold = escapeReg(String(id).replace(/[^a-zA-Z0-9_]/g, "_"));
  next = next.replace(new RegExp(`^var _desk_hold_${hold}[^\\n]*\\n?`, "gm"), "");
  return next;
}

function stripDeskRules(src) {
  let text = String(src || "");
  text = text.replace(/\n*\/\/ desk_sol_owner:[^\n]*\n[\s\S]*?\/\/ desk_sol_end:[^\n]*\n?/g, "\n");
  text = text.replace(/^\/\/\s*desk_sol[^\n]*\n?/gm, "");
  text = text.replace(/^var _desk_[^\n]*\n?/gm, "");
  text = text.replace(/function __deskVavY[\s\S]*?function __deskVavPushFan[\s\S]*?\n\}/g, "");
  text = text.replace(/function __deskSunUtcH[\s\S]*?\n\}/g, "");
  text = text.replace(/function __deskAstroStep_[\s\S]*?\n\}\nsetInterval\([^\n]+\n?/g, "");
  text = text.replace(/\(function \(\) \{\n {2}if \(typeof global === 'undefined'\) return;\n[\s\S]*?\}\)\(\);\n?/g, "");
  const re = /defineRule\s*\(\s*['"]desk_sol_[^'"]+['"][\s\S]*?(?=defineRule\s*\(|$)/g;
  return text.replace(re, "").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Облачный apply дописывает блоки стола, которых нет во входящем шарде.
 * Не вызывает стол: удаление правила стола делает только заливка стола.
 */
export function preserveDeskRules(previous, incoming) {
  const prev = String(previous || "");
  let next = String(incoming || "");
  const extra = [];
  const marked = /\n*(\/\/ desk_sol_owner:([^\n]+)\n[\s\S]*?\/\/ desk_sol_end:\2\n?)/g;
  let m;
  while ((m = marked.exec(prev))) {
    const owner = m[2];
    if (!next.includes(`// desk_sol_owner:${owner}\n`)) extra.push(m[1].trim());
  }
  const legacy = /defineRule\s*\(\s*['"](desk_sol_[^'"]+)['"][\s\S]*?(?=defineRule\s*\(|$)/g;
  while ((m = legacy.exec(prev))) {
    if (next.includes(m[1])) continue;
    if (extra.some((b) => b.includes(m[1]))) continue;
    extra.push(m[0].trim());
  }
  if (!extra.length) return next;
  return `${next.replace(/\s*$/, "")}\n\n${extra.join("\n\n")}\n`;
}

/** Кнопка только переключает ячейку. Яркость и канал пишет мост fl_rt_cmd. */
function virtualAssign(cell, expr) {
  return `      dev["form_logic_os"][${esc(cell)}] = ${expr};`;
}

function emitToggle(sol) {
  const id = DESK_PREFIX + sol.id + "_toggle";
  const when = buttonWhen(sol.trigger, pressKind(sol));
  const loads = (sol.targets || []).map(pathOf).filter(Boolean);
  const cells = loads.map(virtCell).filter(Boolean);
  if (!when || !cells.length) return "";
  const mode = String(sol?.params?.mode || "toggle").toLowerCase();
  const flag = "_desk_tog_" + String(sol.id || "").replace(/[^a-zA-Z0-9_]/g, "_");
  let body;
  if (mode === "off" || mode === "on") {
    body = cells.map((c) => virtualAssign(c, mode === "on" ? "true" : "false")).join("\n");
  } else {
    body = [
      `      ${flag} = !${flag};`,
      `      var wantState = ${flag};`,
      ...cells.map((c) => virtualAssign(c, "wantState")),
    ].join("\n");
  }
  return deskEmitRule(id, when, body, {
    pressEdge: !/Press Counter|\scounter$/i.test(when),
    prelude: mode === "off" || mode === "on" ? "" : "  var " + flag + " = false;",
  });
}

function emitAllOff(sol) {
  const id = DESK_PREFIX + sol.id + "_alloff";
  const when = longWhen(sol.trigger);
  const loads = (sol.targets || []).map(pathOf).filter(Boolean);
  if (!when || !loads.length) return "";
  const sets = loads.map((p) => virtualAssign(virtCell(p), "false")).join("\n");
  return deskEmitRule(id, when, sets, {
    pressEdge: !/Press Counter|\scounter$/i.test(when),
  });
}

/** Short: snapshot levels → OFF; next short: restore. */
function emitMasterOffRestore(sol) {
  const id = DESK_PREFIX + sol.id + "_offrestore";
  const when = triggerWhen(sol.trigger);
  const loads = (sol.targets || []).map(pathOf).filter(Boolean);
  if (!when || !loads.length) return "";
  const flag = "_desk_offrest_" + String(sol.id || "").replace(/[^a-zA-Z0-9_]/g, "_");
  const snap = flag + "_snap";
  const save = loads
    .map((p) => {
      const cell = virtCell(p);
      const lines = [
        `        ${snap}[${esc(cell)}] = wbIsOn(readValue(${esc("form_logic_os/" + cell)}));`,
      ];
      if (/\/Channel \d+$/i.test(p)) {
        lines.push(
          `        ${snap}[${esc(cell + "_bri")}] = Number(readValue(${esc("form_logic_os/" + cell + "_bri")}));`,
        );
      }
      return lines.join("\n");
    })
    .join("\n");
  const off = loads.map((p) => "  " + virtualAssign(virtCell(p), "false")).join("\n");
  const restore = loads
    .map((p) => {
      const cell = virtCell(p);
      const lines = [];
      if (/\/Channel \d+$/i.test(p)) {
        lines.push(
          `        if (${snap}[${esc(cell)}]) {`,
          `          var __b = Number(${snap}[${esc(cell + "_bri")}]);`,
          `          if (isNaN(__b) || __b <= 0) __b = 100; if (__b > 100) __b = 100;`,
          `          dev["form_logic_os"][${esc(cell + "_bri")}] = __b;`,
          `        }`,
        );
      }
      lines.push(`        dev["form_logic_os"][${esc(cell)}] = ${snap}[${esc(cell)}] ? true : false;`);
      return lines.join("\n");
    })
    .join("\n");
  return deskEmitRule(
    id,
    when,
    [
      `      if (!${flag}) {`,
      save,
      off,
      `        ${flag} = true;`,
      "      } else {",
      restore,
      `        ${flag} = false;`,
      "      }",
    ].join("\n"),
    {
      pressEdge: true,
      prelude: `  var ${flag} = false;\n  var ${snap} = {};`,
    },
  );
}

function emitCustomSet(sol) {
  const id = DESK_PREFIX + sol.id + "_set";
  const when = triggerWhen(sol.trigger);
  const loads = (sol.targets || []).map(pathOf).filter(Boolean);
  if (!when || !loads.length) return "";
  const val = Number(sol?.params?.val);
  const payload = Number.isFinite(val) ? val : 1;
  const sets = loads
    .map((p) => `      wbActuatorSet(${esc(p)}, ${payload}, ${esc(id)}, 55);`)
    .join("\n");
  return deskEmitRule(id, when, sets, { pressEdge: true });
}

export function supportedDeskSolution(sol) {
  const row = canonSol(sol);
  const sid = String(row?.solutionId || "");
  return (
    SUPPORTED.has(sid) ||
    isDeskClimateSolution(row) ||
    isDeskAstroSolution(row) ||
    isDeskCronSolution(row) ||
    isDeskLightSolution(row) ||
    isDeskSceneSolution(row) ||
    isDeskVavSolution(row) ||
    isDeskAudioSolution(row)
  );
}

function emitOne(sol) {
  const row = canonSol(sol);
  if (!supportedDeskSolution(row)) return "";
  if (isDeskVavSolution(row)) return emitDeskVavSolution(row);
  const sid = String(row.solutionId || "");
  if (isDeskClimateSolution(row)) return emitDeskClimate(row);
  if (isDeskAstroSolution(row)) return emitDeskAstro(row);
  if (isDeskCronSolution(row)) return emitDeskCron(row);
  if (isDeskLightSolution(row)) return emitDeskLight(row);
  if (isDeskSceneSolution(row)) return emitDeskScene(row);
  if (isDeskAudioSolution(row)) return emitDeskAudio(row);
  if (sid === "light_all_off") return emitAllOff(row);
  if (sid === "master_power_off_restore") return emitMasterOffRestore(row);
  if (sid === "custom_control_task") return emitCustomSet(row);
  return emitToggle(row);
}

function chunksFor(list, opts = {}) {
  const chunks = [];
  const rows = list.map(canonSol);
  const helperVav = opts.helperVav ?? opts.helper;
  const helperAstro = opts.helperAstro ?? opts.helper;
  if (helperVav && rows.some(isDeskVavSolution)) {
    const js = emitDeskVavHelper();
    if (js) chunks.push(ownedChunk("__vav", js));
  }
  if (helperAstro && rows.some(isDeskAstroSolution)) {
    const js = emitDeskAstroHelper();
    if (js) chunks.push(ownedChunk("__astro", js));
  }
  for (const sol of rows) {
    const js = emitOne(sol);
    if (js) chunks.push(ownedChunk(sol.id, js));
  }
  return chunks;
}

function joinUser(base, chunks) {
  const banner = "// desk_sol — типовые со стола LAN\n";
  const body = chunks.length ? banner + chunks.join("\n\n") + "\n" : "";
  return ((base ? base + "\n\n" : "") + body).replace(/\n{3,}/g, "\n\n").trim() + (body || base ? "\n" : "");
}

/**
 * onlyIds: правка или долив этих карточек. Остальные defineRule на диске не переписываются.
 * Без onlyIds — полная пересборка правил стола, чужие (не desk_sol) байты остаются.
 */
export function mergeDeskSolutionsIntoUser(userSrc, solutions, opts = {}) {
  const list = (Array.isArray(solutions) ? solutions : []).map(canonSol).filter(supportedDeskSolution);
  const onlyIds = Array.isArray(opts.onlyIds)
    ? opts.onlyIds.map((id) => String(id || "").trim()).filter(Boolean)
    : null;
  if (!onlyIds) {
    const base = stripDeskRules(userSrc);
    const chunks = chunksFor(list, { helper: true });
    const content = joinUser(base, chunks);
    const lint = lintDeskPour(list, chunks.join("\n"));
    return {
      content,
      emitted: chunks.filter((c) => !c.startsWith("// desk_sol_owner:__vav\n") && !c.startsWith("// desk_sol_owner:__astro\n")).length,
      changed: content.trim() !== String(userSrc || "").trim(),
      solutionIds: list.map((s) => String(s.id)),
      lint,
    };
  }
  const targets = list.filter((s) => onlyIds.includes(String(s.id)));
  let text = String(userSrc || "");
  for (const sol of targets) text = dropOwnerBlock(text, String(sol.id));
  if (targets.some(isDeskAstroSolution)) {
    text = dropOwnerBlock(text, "__astro");
    text = text.replace(/function __deskSunUtcH[\s\S]*?\n\}/g, "");
  }
  const chunks = chunksFor(targets, {
    helperVav: targets.some(isDeskVavSolution) && !text.includes("function __deskVavY"),
    helperAstro: false,
  });
  let content = text.replace(/\n{3,}/g, "\n\n").trim();
  if (chunks.length) {
    if (!content.includes("// desk_sol — типовые со стола LAN")) {
      content = (content ? content + "\n\n" : "") + "// desk_sol — типовые со стола LAN";
    }
    content = content.replace(/\s*$/, "") + "\n\n" + chunks.join("\n\n") + "\n";
  } else {
    content = content ? content.replace(/\s*$/, "") + "\n" : "";
  }
  const lint = lintDeskPour(targets, chunks.join("\n"));
  return {
    content,
    emitted: chunks.filter((c) => !c.startsWith("// desk_sol_owner:__vav\n") && !c.startsWith("// desk_sol_owner:__astro\n")).length,
    changed: content.trim() !== String(userSrc || "").trim(),
    solutionIds: targets.map((s) => String(s.id)),
    lint,
  };
}
