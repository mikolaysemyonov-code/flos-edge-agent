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
import { emitDeskAudio, isDeskAudioSolution } from "./runtime-desk-pour-audio.mjs";
import { emitDeskMaster, isDeskMasterSolution } from "./runtime-desk-pour-master.mjs";
import { lintDeskPour, lintDeskUserJs } from "./runtime-desk-pour-lint.mjs";

const DESK_PREFIX = "desk_sol_";
const SUPPORTED = new Set(["light_button_toggle", "socket_button_toggle"]);

function esc(s) {
  return JSON.stringify(String(s ?? ""));
}

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

/** d_wb_mr6cu_97_K3 → wb-mr6cu_97/K3. Клавиша инвертирует железо, не устаревшую виртуалку. */
export function deskVirtCellToPhysPath(cell) {
  const s = String(cell || "");
  const mr = /^d_wb_mr6cu_(\d+)_K(\d+)$/i.exec(s);
  if (mr) return "wb-mr6cu_" + mr[1] + "/K" + mr[2];
  const led = /^d_wb_led_(\d+)_ch(\d+)$/i.exec(s);
  if (led) return "wb-led_" + led[1] + "/Channel " + led[2];
  return "";
}

function wantStateFromPhys(cellOrPath) {
  const phys = String(cellOrPath || "").includes("/")
    ? String(cellOrPath)
    : deskVirtCellToPhysPath(cellOrPath);
  if (phys) return "      var wantState = !wbIsOn(readValue(" + esc(phys) + "));";
  if (!cellOrPath) return "      var wantState = false;";
  return "      var wantState = !wbIsOn(dev[\"form_logic_os\"][" + esc(cellOrPath) + "]);";
}

function buttonWhen(trig, kind) {
  const dev = liveDeskDeviceKey(trig?.deviceTopicKey);
  const cid = deskButtonCounter(trig?.controlId, kind, dev);
  if (!dev || !cid) return "";
  return dev + "/" + cid;
}

function pressKind(sol) {
  const p = String(sol?.params?.press || "single").toLowerCase();
  if (p === "double") return "Double";
  if (p === "long") return "Long";
  if (p === "shortlong") return "Shortlong";
  return "Short";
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
  "_reed",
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
  const safe = extra.filter((b) => lintDeskUserJs(b).ok);
  if (!safe.length) return next;
  return `${next.replace(/\s*$/, "")}\n\n${safe.join("\n\n")}\n`;
}

function virtualAssign(cell, expr) {
  return `      dev["form_logic_os"][${esc(cell)}] = ${expr};`;
}

function physAssign(path, expr) {
  const p = String(path || "");
  const i = p.indexOf("/");
  if (i <= 0) return "";
  return `      dev[${esc(p.slice(0, i))}][${esc(p.slice(i + 1))}] = ${expr};`;
}

function loadAssign(cell, path, expr) {
  const virt = virtualAssign(cell, expr);
  const phys = physAssign(path, expr);
  return phys ? virt + "\n" + phys : virt;
}

function emitToggle(sol) {
  const id = DESK_PREFIX + sol.id + "_toggle";
  const when = buttonWhen(sol.trigger, pressKind(sol));
  const loads = (sol.targets || []).map(pathOf).filter(Boolean);
  const cells = loads.map(virtCell).filter(Boolean);
  if (!when || !cells.length) return "";
  const mode = String(sol?.params?.mode || "toggle").toLowerCase();
  const counter = /Press Counter|\scounter$/i.test(when);
  let body;
  if (mode === "off" || mode === "on") {
    const lit = mode === "on" ? "true" : "false";
    body = cells.map((c, i) => loadAssign(c, loads[i], lit)).join("\n");
  } else {
    body = [
      wantStateFromPhys(loads[0] || cells[0]),
      ...cells.map((c, i) => loadAssign(c, loads[i], "wantState")),
    ].join("\n");
  }
  return deskEmitRule(id, when, body, {
    pressEdge: !counter,
    bootSkip: counter ? 1 : 0,
  });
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
    isDeskMasterSolution(row) ||
    isDeskAudioSolution(row)
  );
}

function emitOne(sol) {
  const row = canonSol(sol);
  if (!supportedDeskSolution(row)) return "";
  if (isDeskClimateSolution(row)) return emitDeskClimate(row);
  if (isDeskAstroSolution(row)) return emitDeskAstro(row);
  if (isDeskCronSolution(row)) return emitDeskCron(row);
  if (isDeskLightSolution(row)) return emitDeskLight(row);
  if (isDeskSceneSolution(row)) return emitDeskScene(row);
  if (isDeskAudioSolution(row)) return emitDeskAudio(row);
  if (isDeskMasterSolution(row)) return emitDeskMaster(row);
  return emitToggle(row);
}

function chunksFor(list, opts = {}) {
  const chunks = [];
  const rows = list.map(canonSol);
  const helperAstro = opts.helperAstro ?? opts.helper;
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

export function repairDeskUserBootSkip(src) {
  let s = String(src || "");
  if (!s) return s;
  if (s.includes("desk_sol") && !/var _desk_sol_ready_at\b/.test(s)) {
    if (/\/\/ desk_sol[^\n]*\n/.test(s)) {
      s = s.replace(/(\/\/ desk_sol[^\n]*\n)/, "$1var _desk_sol_ready_at = Date.now() + 1800;\n");
    } else {
      s = "var _desk_sol_ready_at = Date.now() + 1800;\n" + s;
    }
  }
  s = s.replace(
    /if \(_desk_boot_[A-Za-z0-9_]+ > 0\) \{ _desk_boot_[A-Za-z0-9_]+ = _desk_boot_[A-Za-z0-9_]+ - 1; return; \}/g,
    'if (typeof _desk_sol_ready_at === "number" && Date.now() < _desk_sol_ready_at) { if (typeof newValue !== "undefined") __prevVal = newValue; return; }',
  );
  s = s.replace(
    /_desk_tog_sol_[A-Za-z0-9_]+ = !_desk_tog_sol_[A-Za-z0-9_]+;\s*var wantState = _desk_tog_sol_[A-Za-z0-9_]+;(?=\s*dev\["form_logic_os"\]\["([^"]+)"\])/g,
    (_m, cell) => wantStateFromPhys(cell).trim(),
  );
  s = s.replace(
    /var wantState = !wbIsOn\(dev\["form_logic_os"\]\["([^"]+)"\]\);/g,
    (_m, cell) => wantStateFromPhys(cell).trim(),
  );
  s = s.replace(
    /dev\["form_logic_os"\]\["([^"]+)"\] = (wantState|true|false);(\r?\n[ \t]*dev\["wb-[^"]+"\]\[[^\]]+\] = \2;)?/g,
    (full, cell, expr, already) => {
      if (already) return full;
      const path = deskVirtCellToPhysPath(cell);
      if (!path) return full;
      const slash = path.indexOf("/");
      return (
        full +
        "\n      dev[" +
        esc(path.slice(0, slash)) +
        "][" +
        esc(path.slice(slash + 1)) +
        "] = " +
        expr +
        ";"
      );
    },
  );
  return s;
}

function joinUser(base, chunks) {
  const banner = "// desk_sol — типовые со стола LAN\nvar _desk_sol_ready_at = Date.now() + 1800;\n";
  const body = chunks.length ? banner + chunks.join("\n\n") + "\n" : "";
  return repairDeskUserBootSkip(
    ((base ? base + "\n\n" : "") + body).replace(/\n{3,}/g, "\n\n").trim() + (body || base ? "\n" : ""),
  );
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
  content = repairDeskUserBootSkip(content);
  return {
    content,
    emitted: chunks.filter((c) => !c.startsWith("// desk_sol_owner:__vav\n") && !c.startsWith("// desk_sol_owner:__astro\n")).length,
    changed: content.trim() !== String(userSrc || "").trim(),
    solutionIds: targets.map((s) => String(s.id)),
    lint,
  };
}
