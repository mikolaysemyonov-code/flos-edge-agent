/**
 * Заливка со стола: имена → 00_core, сценарии → 40_rules_user.
 * scope: names | rules | all — как split на Vercel.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildDeskPourPreview, deskMarkingPath, readDeskDocument, readDeskMarking } from "./runtime-desk-marking.mjs";
import { isDaliChannelId } from "./runtime-desk-dali.mjs";
import { findContinuousOutputClash, findScheduleOutputClash, listDeskSolutions } from "./runtime-desk-solutions.mjs";
import {
  isLoadControl,
  liveDeskDeviceKey,
  readPouredChannelMarks,
  readPouredDeskSnapshot,
} from "./runtime-desk-rules-marks.mjs";
import { mergeDeskNamesIntoCore } from "./runtime-desk-pour-core.mjs";
import { mergeDeskThermostatsIntoCore } from "./runtime-desk-pour-thermostat.mjs";
import {
  collectFlosIdsFromReleaseRing,
  prepareCoreWithStaleHide,
} from "./runtime-desk-pour-stale.mjs";
import { mergeDeskSolutionsIntoUser, supportedDeskSolution } from "./runtime-desk-pour-user.mjs";
import { readReleaseRing } from "./runtime-desk-releases.mjs";
import { formatDeskShelfLabel } from "./runtime-desk-shelves.mjs";

function deployDir() {
  return (
    process.env.FLOS_WB_RULES_DEPLOY_DIR ||
    process.env.REACTOR_WB_RULES_DEPLOY_DIR ||
    "/etc/wb-rules"
  ).trim();
}

function readShard(name) {
  try {
    return fs.readFileSync(path.join(deployDir(), name), "utf8");
  } catch {
    return "";
  }
}

function isDriveClose(controlId) {
  return /^(Curtain|Actuator)\s+\d+\s+Close$/i.test(String(controlId || "").trim());
}

function lastLiveChannelMap() {
  try {
    const file = path.join(path.dirname(deskMarkingPath()), "desk-last-shelves.json");
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    const map = new Map();
    for (const s of Array.isArray(json?.shelves) ? json.shelves : []) {
      const key = liveDeskDeviceKey(s?.deviceTopicKey);
      for (const c of Array.isArray(s?.channels) ? s.channels : []) {
        if (c?.controlId) map.set(key + "\0" + String(c.controlId).trim(), c);
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

function withDaliTemp(row, live) {
  if (!row || !isDaliChannelId(row.controlId)) return row;
  if (row.tempControl) return row;
  const ch = live.get(row.deviceTopicKey + "\0" + row.controlId);
  const fromLive = typeof ch?.tempControl === "string" ? ch.tempControl.trim() : "";
  return { ...row, tempControl: fromLive || "wanted_colour_temperature" };
}

function namedLoadsFromDesk() {
  const shelves = readDeskMarking()?.shelves || {};
  const live = lastLiveChannelMap();
  const out = [];
  const seenNamePath = new Set();
  for (const [deviceTopicKey, shelf] of Object.entries(shelves)) {
    const chs = shelf?.channels || {};
    for (const [controlId, ch] of Object.entries(chs)) {
      if (!isLoadControl(controlId)) continue;
      if (isDriveClose(controlId)) continue;
      const name = typeof ch?.name === "string" ? ch.name.trim() : "";
      if (!name) continue;
      const key = liveDeskDeviceKey(deviceTopicKey);
      const pathKey = key + "/" + String(controlId).trim();
      if (seenNamePath.has(pathKey)) continue;
      seenNamePath.add(pathKey);
      const tempControl = typeof ch?.tempControl === "string" ? ch.tempControl.trim() : "";
      out.push(withDaliTemp({ deviceTopicKey: key, controlId, name, tempControl }, live));
    }
  }
  return out;
}

/** Цель правила без имени всё равно получает ячейку и мост. Подпись — тип и номер. */
function unnamedTargetsForBridge(solutions, named) {
  const have = new Set((named || []).map((r) => r.deviceTopicKey + "\0" + r.controlId));
  const live = lastLiveChannelMap();
  const out = [];
  const seen = new Set();
  for (const sol of solutions || []) {
    for (const t of sol?.targets || []) {
      if (!t?.deviceTopicKey || !t?.controlId || isDriveClose(t.controlId)) continue;
      const deviceTopicKey = liveDeskDeviceKey(t.deviceTopicKey);
      const controlId = String(t.controlId).trim();
      const key = deviceTopicKey + "\0" + controlId;
      if (have.has(key) || seen.has(key)) continue;
      seen.add(key);
      const mod = formatDeskShelfLabel(deviceTopicKey) || deviceTopicKey;
      out.push(withDaliTemp({ deviceTopicKey, controlId, name: mod + " · " + controlId }, live));
    }
  }
  return out;
}

/** sha256 байт, которые пишем на диск. Не FNV и не обрезок. */
export function diskRevisionId(parts) {
  const h = crypto.createHash("sha256").update(parts.join("\n"), "utf8").digest("hex");
  return "sha256:" + h;
}

function buildCoreRepair(coreSrc, named, opts = {}) {
  const core = mergeDeskNamesIntoCore(coreSrc, named);
  if (!core.ok) return core;
  const ringIds = collectFlosIdsFromReleaseRing(readReleaseRing());
  const prepared = prepareCoreWithStaleHide(core.content, {
    beforeIds: [...(core.removedIds || [])],
    ringIds,
    extraIds: core.removedIds || [],
    persist: opts.persist === true,
  });
  return {
    ok: true,
    content: prepared.content,
    changed: core.changed || prepared.changed || prepared.content !== coreSrc,
    removedIds: core.removedIds || [],
    hiddenGhosts: prepared.ghostCount,
    activeIds: prepared.activeIds || [],
  };
}

/** names | rules | all */
export function normalizePourScope(raw) {
  const s = String(raw || "all").trim().toLowerCase();
  if (s === "names" || s === "marking" || s === "name") return "names";
  if (s === "rules" || s === "scenarios" || s === "solutions") return "rules";
  return "all";
}

function deskFileBlocked() {
  if (!readDeskDocument().unreadable) return null;
  return {
    ok: false,
    canPour: false,
    canPourNames: false,
    canPourRules: false,
    canRepair: false,
    error: "marking_unreadable",
    reason: "файл стола не читается",
    shards: [],
    loadOrder: [],
    ready: {},
    rows: [],
    gaps: [],
    unsupported: [],
  };
}

export function assessDeskCanPour(preview) {
  const blocked = deskFileBlocked();
  if (blocked) return blocked;
  const p = preview || buildDeskPourPreview(readDeskMarking(), readPouredChannelMarks(), readPouredDeskSnapshot().rules || []);
  const unnamed = p.ready?.blocked || 0;
  const core = readShard("00_core.js");
  const coreHasFlos = /defineVirtualDevice\s*\(\s*["']form_logic_os["']/.test(core);
  const hard = [];
  const named = namedLoadsFromDesk();
  const canSeed = !coreHasFlos && named.length > 0;
  if (!coreHasFlos && !canSeed) {
    hard.push("на диске нет form_logic_os в 00_core");
  }
  const sols = listDeskSolutions();
  const unsupported = sols.filter((s) => !supportedDeskSolution(s));
  const supported = sols.filter(supportedDeskSolution);
  const diffs = (p.rows || []).filter((r) => r.status === "new_name" || r.status === "name" || r.status === "card");
  const repair = coreHasFlos
    ? buildCoreRepair(core, named, { persist: false })
    : { changed: false, hiddenGhosts: 0 };
  const canRepair = coreHasFlos;
  const canPourNames = hard.length === 0 && (diffs.length > 0 || Boolean(repair.changed) || canSeed);
  const canPourRules = hard.length === 0 && coreHasFlos && supported.length > 0;
  const hasPourWork = canPourNames || canPourRules || Boolean(repair.hiddenGhosts);
  if (!hasPourWork && !canRepair) hard.push("нечего заливать");
  if (unsupported.length && !supported.length && !diffs.length && !repair.changed && !canRepair) {
    hard.push("дим и прочие карточки — пока из облака");
  }
  const canPour = hard.length === 0 && (canPourNames || canPourRules || Boolean(repair.changed || repair.hiddenGhosts));
  const hints = [];
  if (unnamed > 0) hints.push(unnamed + " без имени — пропустим");
  if (canPourNames && canPourRules) hints.unshift("Сначала имена, потом сценарии.");
  else if (canPourNames) hints.unshift("Можно залить имена на щит.");
  else if (canPourRules) hints.unshift("Можно залить сценарии на щит.");
  else if (canRepair) hints.unshift("Убрать дубли в дашборде");
  return {
    canPour,
    canPourNames,
    canPourRules,
    canRepair,
    reason: (canPour || canRepair ? hints : hard).filter(Boolean).join(" · ") || "Превью. Диск не трогаем.",
    ready: p.ready,
    rows: p.rows,
    gaps: p.gaps,
    unsupported: unsupported.map((s) => s.solutionId),
  };
}

export function buildDeskPourPackage(scopeRaw = "all", opts = {}) {
  const onlyIds = Array.isArray(opts.solutionIds)
    ? opts.solutionIds.map((id) => String(id || "").trim()).filter(Boolean)
    : [];
  const scope = onlyIds.length ? "rules" : normalizePourScope(scopeRaw);
  const blocked = deskFileBlocked();
  if (blocked) return { ...blocked, scope };
  const gate = assessDeskCanPour();
  const wantNames = scope === "all" || scope === "names";
  let wantRules = scope === "all" || scope === "rules";
  const DESK_POUR_RULES_CAP = 8;
  if (wantRules && !onlyIds.length) {
    const n = listDeskSolutions().filter(supportedDeskSolution).length;
    if (n > DESK_POUR_RULES_CAP) {
      if (scope === "rules") {
        return {
          ok: false,
          canPour: false,
          canPourNames: gate.canPourNames,
          canPourRules: false,
          error: "solution_ids_over_cap",
          reason: "не больше " + DESK_POUR_RULES_CAP + " сценариев за раз — долей у карточки",
          scope,
          shards: [],
          loadOrder: [],
        };
      }
      wantRules = false;
    }
  }
  if (scope === "names" && !gate.canPourNames && !gate.canRepair) {
    return { ok: false, ...gate, scope, shards: [], loadOrder: [] };
  }
  if (scope === "rules" && !gate.canPourRules) {
    return { ok: false, ...gate, scope, shards: [], loadOrder: [] };
  }
  if (scope === "all" && !gate.canPour) {
    return { ok: false, ...gate, scope, shards: [], loadOrder: [] };
  }
  if (wantRules) {
    const live = listDeskSolutions().filter(supportedDeskSolution);
    const clash = findContinuousOutputClash(live) || findScheduleOutputClash(live);
    const hit = clash && (onlyIds.length === 0 || clash.ids.some((id) => onlyIds.includes(id)));
    if (hit) {
      return {
        ok: false,
        canPour: false,
        canPourNames: false,
        canPourRules: false,
        error: clash.error,
        reason:
          clash.error === "output_schedule"
            ? "расписание и постоянное правило на одном выходе"
            : "два постоянных правила на один выход",
        scope,
        shards: [],
        loadOrder: [],
        deviceTopicKey: clash.deviceTopicKey,
        controlId: clash.controlId,
        solutionIds: clash.ids,
      };
    }
  }
  const coreSrc = readShard("00_core.js");
  const userSrc = readShard("40_rules_user.js") || readShard("40_rules_integrator.js");
  const named = namedLoadsFromDesk();
  const shards = [];
  let hiddenGhosts = 0;
  let removedIds = [];
  let activeIds = [];
  let namedCount = 0;
  let emittedSolutions = 0;

  if (wantNames) {
    const core = buildCoreRepair(coreSrc, named, { persist: true });
    if (!core.ok) return { ok: false, canPour: false, reason: core.error || "core", shards: [], scope };
    if (core.changed) {
      shards.push({ filename: "00_core.js", content: core.content });
      namedCount = named.length;
    }
    hiddenGhosts = core.hiddenGhosts || 0;
    removedIds = core.removedIds || [];
    activeIds = core.activeIds || [];
  }

  let pouredSolutionIds = [];
  if (wantRules) {
    const sols = listDeskSolutions().filter(supportedDeskSolution);
    const user = mergeDeskSolutionsIntoUser(userSrc, sols, onlyIds.length ? { onlyIds } : {});
    pouredSolutionIds = user.solutionIds || [];
    if (user.lint && user.lint.ok === false) {
      return {
        ok: false,
        canPour: false,
        canPourNames: false,
        canPourRules: false,
        reason: "заливка опасна для щита: " + (user.lint.errors || []).join(", "),
        error: "pour_unsafe",
        scope,
        shards: [],
        loadOrder: [],
        solutionIds: pouredSolutionIds,
      };
    }
    if (user.changed) {
      shards.push({ filename: "40_rules_user.js", content: user.content });
      emittedSolutions = user.emitted;
    }
    const pouredSols = onlyIds.length
      ? sols.filter((s) => onlyIds.includes(String(s.id)))
      : sols;
    const extra = unnamedTargetsForBridge(pouredSols, named);
    if (extra.length) {
      const bridged = buildCoreRepair(coreSrc, named.concat(extra), { persist: true });
      if (bridged.ok && bridged.changed) {
        const shard = { filename: "00_core.js", content: bridged.content };
        const prev = shards.findIndex((s) => s.filename === "00_core.js");
        if (prev >= 0) shards[prev] = shard;
        else shards.push(shard);
        hiddenGhosts = bridged.hiddenGhosts || hiddenGhosts;
        removedIds = bridged.removedIds || removedIds;
        activeIds = bridged.activeIds || activeIds;
      }
    }
    const coreNow = shards.find((s) => s.filename === "00_core.js")?.content || coreSrc;
    const therm = mergeDeskThermostatsIntoCore(coreNow, pouredSols);
    if (therm.ok && therm.changed) {
      const shard = { filename: "00_core.js", content: therm.content };
      const prev = shards.findIndex((s) => s.filename === "00_core.js");
      if (prev >= 0) shards[prev] = shard;
      else shards.push(shard);
    }
  }

  if (onlyIds.length && pouredSolutionIds.length === 0) {
    return {
      ok: false,
      canPour: false,
      reason: "нет такой карточки на столе",
      scope,
      shards: [],
      solutionIds: [],
    };
  }

  if (!shards.length) {
    return {
      ok: false,
      canPour: false,
      canPourNames: gate.canPourNames,
      canPourRules: gate.canPourRules,
      canRepair: gate.canRepair,
      reason: scope === "names"
        ? "имена уже на щите"
        : scope === "rules"
          ? "сценарии уже на щите"
          : "стол уже совпадает с диском",
      shards: [],
      scope,
      solutionIds: pouredSolutionIds,
    };
  }
  const revisionId = diskRevisionId(shards.map((s) => s.filename + "\n" + s.content));
  return {
    ok: true,
    canPour: true,
    canPourNames: gate.canPourNames,
    canPourRules: gate.canPourRules,
    canRepair: gate.canRepair,
    reason: gate.reason,
    scope,
    revisionId,
    loadOrder: shards.map((s) => s.filename),
    shards,
    emittedSolutions,
    solutionIds: pouredSolutionIds,
    namedCount,
    hiddenGhosts,
    removedIds,
    activeIds,
  };
}

/** MQTT-only починка, если диск уже «совпал», а в WB UI ещё призраки. */
export function buildDeskMqttRepairPlan() {
  const coreSrc = readShard("00_core.js");
  if (!/defineVirtualDevice\s*\(\s*["']form_logic_os["']/.test(coreSrc)) {
    return { ok: false, reason: "на диске нет form_logic_os в 00_core" };
  }
  const named = namedLoadsFromDesk();
  const core = buildCoreRepair(coreSrc, named, { persist: true });
  if (!core.ok) return { ok: false, reason: core.error || "core" };
  const shards = [];
  if (core.changed) shards.push({ filename: "00_core.js", content: core.content });
  const revisionId = shards.length
    ? diskRevisionId(shards.map((s) => s.filename + "\n" + s.content))
    : "";
  return {
    ok: true,
    shards,
    revisionId,
    removedIds: core.removedIds || [],
    activeIds: core.activeIds || [],
    hiddenGhosts: core.hiddenGhosts || 0,
    changed: core.changed,
  };
}
