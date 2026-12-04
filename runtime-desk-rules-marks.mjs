/**
 * Имена контактов из залитых 40_rules*. Не пишем rules — только читаем.
 */
import fs from "node:fs";
import path from "node:path";
import {
  canonicalDeskShelfKey,
  formatDeskShelfLabel,
  isDeskDriveControl,
  isDeskShelfChannelControl,
  parseDeskDeviceKey,
} from "./runtime-desk-shelves.mjs";

function deployDir() {
  return (
    process.env.FLOS_WB_RULES_DEPLOY_DIR ||
    process.env.REACTOR_WB_RULES_DEPLOY_DIR ||
    "/etc/wb-rules"
  ).trim();
}

/** controlId → title из defineVirtualDevice cells. */
export function parseCellTitles(source) {
  const titles = {};
  const re = /"([^"]+)":\s*\{\s*type:\s*"[^"]+"\s*,\s*title:\s*"((?:\\.|[^"\\])*)"/g;
  let m;
  while ((m = re.exec(String(source ?? "")))) {
    const id = m[1];
    const title = m[2].replace(/\\"/g, '"').trim();
    if (id && title && !/^FORM LOGIC/i.test(title)) titles[id] = title;
  }
  return titles;
}

/** Id, который опубликовала шина. Скан и заливка пишут его как есть. */
export function liveDeskDeviceKey(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  return canonicalDeskShelfKey(s);
}

function putMark(out, deviceKey, controlId, name) {
  const key = liveDeskDeviceKey(deviceKey);
  const cid = String(controlId ?? "").trim();
  const n = String(name ?? "").trim();
  if (!key || !cid || !n) return;
  if (!out[key]) out[key] = {};
  if (!out[key][cid]) out[key][cid] = n;
}

/** Пара controlId → физика из fl_rt_cmd_/fl_rt_mir_ и ячеек title. */
export function parseChannelMarksFromRules(source) {
  const text = String(source ?? "");
  const titles = parseCellTitles(text);
  const out = {};
  const ruleRe =
    /defineRule\s*\(\s*['"](fl_rt_(?:cmd|mir)_)([^'"]+)['"][\s\S]*?(?=defineRule\s*\(|$)/g;
  let m;
  while ((m = ruleRe.exec(text))) {
    const controlId = m[2];
    const chunk = m[0];
    const cell = /['"](wb-[a-z0-9-]+_\d+(?:_\d+)?)\/([^'"]+)['"]/i.exec(chunk);
    if (!cell) continue;
    const title = titles[controlId] || titles[controlId.replace(/_+$/, "")];
    if (title) putMark(out, cell[1], cell[2], title.replace(/\s*·\s*яркость$/i, ""));
  }
  return out;
}

function isIntegratorShardName(name) {
  return /^(00_|15_|20_|30_|40_rules).*\.js$/i.test(name) || name === "40_rules_integrator.js";
}

function listShardFiles() {
  const dir = deployDir();
  try {
    return fs.readdirSync(dir).filter(isIntegratorShardName).map((name) => ({
      filename: name,
      content: fs.readFileSync(path.join(dir, name), "utf8"),
    }));
  } catch {
    return [];
  }
}

export function readPouredChannelMarks() {
  const out = {};
  for (const file of listShardFiles()) {
    try {
      const parsed = parseChannelMarksFromRules(file.content);
      for (const [dev, ch] of Object.entries(parsed)) {
        if (!out[dev]) out[dev] = {};
        Object.assign(out[dev], ch);
      }
    } catch {
      /* skip unreadable shard */
    }
  }
  return out;
}

function uniqueContacts(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const k = `${row.deviceTopicKey}|${row.controlId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(row);
  }
  return out;
}

/** Список залитых defineRule без тел: id, имя, контакты. Mirror/bri не дублируем. */
export function parsePouredRuleRows(source, filename) {
  const text = String(source ?? "");
  const titles = parseCellTitles(text);
  const file = String(filename ?? "");
  const rows = [];
  const ruleRe = /defineRule\s*\(\s*['"]([^'"]+)['"][\s\S]*?(?=defineRule\s*\(|$)/g;
  let m;
  while ((m = ruleRe.exec(text))) {
    const id = m[1];
    if (/^fl_rt_(mir|bri|temp)_/.test(id)) continue;
    const contacts = [];
    const cellRe = /['"](wb-[a-z0-9-]+(?:_\d+(?:_\d+)?)?)\/([^'"]+)['"]/gi;
    let c;
    while ((c = cellRe.exec(m[0]))) {
      const deviceTopicKey = liveDeskDeviceKey(c[1]);
      const controlId = String(c[2] ?? "")
        .trim()
        .replace(/\s+(?:Single|Shortlong|Long|Short|Double)\s+Press(?:\s+Counter)?$/i, "")
        .replace(/\s+counter$/i, "")
        .replace(/\s+Counter$/i, "")
        .trim();
      if (!isDeskShelfChannelControl(controlId, deviceTopicKey)) continue;
      contacts.push({ deviceTopicKey, controlId });
    }
    const uniq = uniqueContacts(contacts);
    if (!uniq.length && !/^fl_rt_cmd_/.test(id)) continue;
    const stem = id.replace(/^fl_rt_cmd_/, "");
    const title = (titles[stem] || titles[id] || "").replace(/\s*·\s*яркость$/i, "");
    const kind = /^fl_rt_cmd_/.test(id) ? "marking" : /authored_|nodes_v1_|40_rules/i.test(`${id} ${file}`) ? "user" : "core";
    if (kind === "core") continue;
    rows.push({ id, title, kind, file, contacts: uniq });
  }
  const ownerRe = /\/\/ desk_sol_owner:([^\n]+)\n([\s\S]*?)\/\/ desk_sol_end:\1/g;
  while ((m = ownerRe.exec(text))) {
    const owner = String(m[1] || "").trim();
    if (!owner || owner.startsWith("__")) continue;
    const id = "desk_sol_" + owner;
    if (rows.some((r) => r.id === id || String(r.id).startsWith(id + "_"))) continue;
    const contacts = [];
    const lineRe = /\/\/ (?:load|when) (wb-[a-z0-9-]+(?:_\d+)?)\/([^\n]+)/gi;
    let c;
    while ((c = lineRe.exec(m[2]))) {
      const deviceTopicKey = liveDeskDeviceKey(c[1]);
      const controlId = String(c[2] ?? "")
        .trim()
        .replace(/\s+(?:Single|Shortlong|Long|Short|Double)\s+Press(?:\s+Counter)?$/i, "")
        .replace(/\s+counter$/i, "")
        .replace(/\s+Counter$/i, "")
        .trim();
      if (!isDeskShelfChannelControl(controlId, deviceTopicKey)) continue;
      contacts.push({ deviceTopicKey, controlId });
    }
    rows.push({ id, title: "", kind: "user", file, contacts: uniqueContacts(contacts) });
  }
  return rows;
}

function scenarioFamilyId(id) {
  return String(id).replace(/_(long|shortlong|hold_release|short|double|release)$/i, "");
}

function humanScenarioTitle(id) {
  const s = String(id || "");
  if (/dim_hold/i.test(s)) return "Дим-удержание";
  if (/all_?off/i.test(s)) return "Все выкл";
  if (/button_toggle|_toggle$/i.test(s)) return "Переключение";
  return "Сценарий";
}

function scenarioHint(r) {
  const di = (r.contacts || []).find((c) => /^Input /i.test(c.controlId));
  const c = di || (r.contacts || [])[0];
  if (!c) return "";
  const sku = formatDeskShelfLabel(c.deviceTopicKey);
  return sku ? `${sku} · ${c.controlId}` : c.controlId;
}

function marksFromMarking(marking) {
  const out = {};
  for (const r of marking) {
    const title = String(r.title || "").trim();
    if (!title) continue;
    for (const c of r.contacts || []) putMark(out, c.deviceTopicKey, c.controlId, title);
  }
  return out;
}

function scenarioLoadPhrase(r, marks) {
  const names = [];
  const seen = new Set();
  for (const c of r.contacts || []) {
    if (!isLoadControl(c.controlId)) continue;
    const n = marks[liveDeskDeviceKey(c.deviceTopicKey)]?.[c.controlId];
    if (!n || seen.has(n)) continue;
    seen.add(n);
    names.push(n);
  }
  return compactLoadNames(names).join(" · ");
}

function disambiguateScenarioTitles(rows, marks) {
  const withPhrase = rows.map((r) => {
    if (r.kind !== "user") return r;
    const phrase = scenarioLoadPhrase(r, marks);
    return phrase ? { ...r, title: `${r.title} · ${phrase}` } : r;
  });
  const counts = new Map();
  for (const r of withPhrase) {
    if (r.kind !== "user") continue;
    counts.set(r.title, (counts.get(r.title) || 0) + 1);
  }
  return withPhrase.map((r) => {
    if (r.kind !== "user" || (counts.get(r.title) || 0) < 2) return r;
    if (scenarioLoadPhrase(r, marks)) return r;
    const hint = scenarioHint(r);
    return hint ? { ...r, title: `${r.title} · ${hint}` } : r;
  });
}

export function collapsePouredRuleRows(rows) {
  const marking = [];
  const groups = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (r.kind === "marking") {
      marking.push(r);
      continue;
    }
    const fam = scenarioFamilyId(r.id);
    const prev = groups.get(fam);
    groups.set(fam, {
      id: fam,
      title: humanScenarioTitle(r.id),
      card: humanScenarioTitle(r.id),
      kind: "user",
      file: r.file,
      contacts: uniqueContacts([...(prev?.contacts || []), ...(r.contacts || [])]),
    });
  }
  const users = disambiguateScenarioTitles([...groups.values()], marksFromMarking(marking));
  const marks = marking.sort(contactSort);
  return [...marks, ...users];
}

function contactSort(a, b) {
  const ca = a.contacts?.[0] || {};
  const cb = b.contacts?.[0] || {};
  const sa = parseDeskDeviceKey(ca.deviceTopicKey)?.slave ?? 0;
  const sb = parseDeskDeviceKey(cb.deviceTopicKey)?.slave ?? 0;
  if (sa !== sb) return sa - sb;
  const d = String(ca.deviceTopicKey || "").localeCompare(String(cb.deviceTopicKey || ""));
  if (d) return d;
  const na = Number(/(\d+)\s*$/.exec(ca.controlId)?.[1] || 0);
  const nb = Number(/(\d+)\s*$/.exec(cb.controlId)?.[1] || 0);
  return na - nb;
}

export const DESK_CARD_IDS = [
  "light_button_toggle",
  "light_dim_hold_mcm",
  "light_cct_hold",
  "light_all_off",
  "socket_button_toggle",
  "curtain_button_toggle",
  "curtain_button_open",
  "curtain_button_close",
  "curtain_button_stop",
];
export const DESK_CARD_RU = {
  light_button_toggle: "Переключение",
  light_dim_hold_mcm: "Дим-удержание",
  light_cct_hold: "Температура DALI",
  light_all_off: "Все выкл",
  socket_button_toggle: "Розетка",
  curtain_button_toggle: "Штора открыть/закрыть",
  curtain_button_open: "Штора открыть",
  curtain_button_close: "Штора закрыть",
  curtain_button_stop: "Штора стоп",
};

export function cardsFromHints(hints) {
  const set = new Set(Array.isArray(hints) ? hints : []);
  return DESK_CARD_IDS.filter((id) => set.has(DESK_CARD_RU[id]));
}

/** Все выкл не живёт вместе с кликом/димом на одном контакте. */
export function exclusiveDeskCards(ids) {
  const allow = new Set(DESK_CARD_IDS);
  const out = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id)).filter((id) => allow.has(id)))];
  if (out.includes("light_all_off") && out.length > 1) {
    return out.filter((id) => id !== "light_all_off");
  }
  return out;
}

export function isLoadControl(controlId) {
  const c = String(controlId ?? "").trim();
  return (
    /^Channel \d+$/i.test(c) ||
    /^K\d+$/i.test(c) ||
    isDeskDriveControl(c) ||
    /^bus_\d+_(?:g\d+|\d+)$/i.test(c) ||
    /^player$/i.test(c)
  );
}

/** «Спальня · линия 1» + «Спальня · линия 2» → «Спальня · линия 1 · 2». */
export function compactLoadNames(names) {
  const items = (Array.isArray(names) ? names : []).map((n) => String(n).trim()).filter(Boolean);
  const groups = [];
  for (const n of items) {
    const m = /^(.*?)(\d+)\s*$/.exec(n);
    if (!m) {
      groups.push({ text: n });
      continue;
    }
    const stem = m[1].replace(/[\s·]+$/, "");
    const prev = groups[groups.length - 1];
    if (prev && prev.stem === stem) prev.nums.push(m[2]);
    else groups.push({ stem, nums: [m[2]] });
  }
  return groups.map((g) => (g.stem ? `${g.stem} ${g.nums.join(" · ")}` : g.text));
}

/** На кнопке — имена линий из той же карточки, без выдумки. */
export function pouredLoadsForContact(rules, marks, deviceTopicKey, controlId) {
  const key = liveDeskDeviceKey(deviceTopicKey);
  const cid = String(controlId ?? "").trim();
  if (!key || !cid || isLoadControl(cid)) return [];
  const names = [];
  const seen = new Set();
  for (const r of Array.isArray(rules) ? rules : []) {
    if (r.kind === "marking") continue;
    const contacts = r.contacts || [];
    const hit = contacts.some(
      (c) => liveDeskDeviceKey(c.deviceTopicKey) === key && String(c.controlId) === cid,
    );
    if (!hit) continue;
    for (const c of contacts) {
      if (!isLoadControl(c.controlId)) continue;
      const dev = liveDeskDeviceKey(c.deviceTopicKey);
      const mark = marks?.[dev]?.[c.controlId] || marks?.[c.deviceTopicKey]?.[c.controlId] || "";
      const label = mark || `${formatDeskShelfLabel(dev) || dev} · ${c.controlId}`;
      if (seen.has(label)) continue;
      seen.add(label);
      names.push(label);
    }
  }
  return compactLoadNames(names);
}

/** На линии — какие входы из той же карточки, без выдумки. */
export function pouredButtonsForContact(rules, marks, deviceTopicKey, controlId) {
  const key = liveDeskDeviceKey(deviceTopicKey);
  const cid = String(controlId ?? "").trim();
  if (!key || !cid || !isLoadControl(cid)) return [];
  const names = [];
  const seen = new Set();
  for (const r of Array.isArray(rules) ? rules : []) {
    if (r.kind === "marking") continue;
    const contacts = r.contacts || [];
    const hit = contacts.some(
      (c) => liveDeskDeviceKey(c.deviceTopicKey) === key && String(c.controlId) === cid,
    );
    if (!hit) continue;
    for (const c of contacts) {
      if (isLoadControl(c.controlId)) continue;
      const dev = liveDeskDeviceKey(c.deviceTopicKey);
      const mark = marks?.[dev]?.[c.controlId] || marks?.[c.deviceTopicKey]?.[c.controlId] || "";
      const label = mark || `${formatDeskShelfLabel(dev) || dev} · ${c.controlId}`;
      if (seen.has(label)) continue;
      seen.add(label);
      names.push(label);
    }
  }
  return names;
}

/** На полке — имя карточки, без комнаты и без SKU. */
export function shortPouredHint(title) {
  const s = String(title || "").trim();
  const first = s.split(/\s*·\s*/)[0];
  if (Object.values(DESK_CARD_RU).includes(first)) return first;
  return s
    .replace(/\s*·\s*WB-.+$/i, "")
    .replace(/\s*·\s*(Channel|Input|K)\s+\S+$/i, "")
    .trim();
}

/** Сценарии на контакте: что поправить, без тел rules. */
export function pouredHintsForContact(rules, deviceTopicKey, controlId) {
  const key = liveDeskDeviceKey(deviceTopicKey);
  const cid = String(controlId ?? "").trim();
  if (!key || !cid) return [];
  const titles = [];
  const seen = new Set();
  for (const r of Array.isArray(rules) ? rules : []) {
    if (r.kind === "marking") continue;
    const hit = (r.contacts || []).some(
      (c) => liveDeskDeviceKey(c.deviceTopicKey) === key && String(c.controlId) === cid,
    );
    if (!hit) continue;
    const t = r.card || shortPouredHint(r.title);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    titles.push(t);
  }
  return titles;
}

/** Сценарии не отрезаем именами каналов: в списке сначала места под правила, остаток — разметка. */
export const MAX_POURED_RULES = 480;

export function capPouredRules(collapsed) {
  const rows = Array.isArray(collapsed) ? collapsed : [];
  const users = rows.filter((r) => r.kind === "user");
  const marks = rows.filter((r) => r.kind !== "user");
  const userShown = users.slice(0, MAX_POURED_RULES);
  const markShown = marks.slice(0, Math.max(0, MAX_POURED_RULES - userShown.length));
  return {
    rules: [...markShown, ...userShown],
    ruleCount: rows.length,
    rulesOmitted: rows.length - markShown.length - userShown.length,
  };
}

export function readPouredDeskSnapshot() {
  const files = listShardFiles();
  const rules = [];
  for (const file of files) {
    rules.push(...parsePouredRuleRows(file.content, file.filename));
  }
  const collapsed = collapsePouredRuleRows(rules);
  let revisionId = "";
  try {
    const hashPath = (
      process.env.FLOS_WB_RULES_RELEASE_HASH_PATH ||
      process.env.REACTOR_WB_RULES_RELEASE_HASH_PATH ||
      "/etc/formlogic/current_release.hash"
    ).trim();
    revisionId = fs.readFileSync(hashPath, "utf8").trim();
  } catch {
    revisionId = "";
  }
  const capped = capPouredRules(collapsed);
  return {
    revisionId,
    files: files.map((f) => ({ filename: f.filename, bytes: Buffer.byteLength(f.content, "utf8") })),
    rules: capped.rules,
    ruleCount: capped.ruleCount,
    rulesOmitted: capped.rulesOmitted,
  };
}
