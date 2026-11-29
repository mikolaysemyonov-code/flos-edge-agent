/**
 * Свет по солнцу: ON до заката, OFF после восхода, опционально гашение в час.
 * NOAA, cron каждую минуту, TZ контроллера. Полярная ночь — пропуск.
 */
import { wbActuatorSetLines } from "./runtime-desk-pour-light.mjs";
import { physPath } from "./runtime-desk-pour-core.mjs";

export const DESK_ASTRO_IDS = new Set(["scene_astro_on"]);

function esc(s) {
  return JSON.stringify(String(s ?? ""));
}

function pathOf(c) {
  if (!c?.deviceTopicKey || !c?.controlId) return "";
  return physPath(c.deviceTopicKey, c.controlId);
}

function num(params, key, fallback) {
  const n = Number(params?.[key]);
  return Number.isFinite(n) ? n : fallback;
}

function clampPct(n, fallback) {
  const v = Number(n);
  if (Number.isFinite(v)) return Math.max(0, Math.min(100, v));
  return fallback;
}

function clampOffset(n) {
  return Math.max(-180, Math.min(180, Math.round(Number(n) || 0)));
}

export function deskSunUtcHours(lat, lon, year, month, day, rising, zenithDeg) {
  const zenith = Number.isFinite(zenithDeg) ? zenithDeg : 90.833;
  const N1 = Math.floor((275 * month) / 9);
  const N2 = Math.floor((month + 9) / 12);
  const N3 = 1 + Math.floor((year - 4 * Math.floor(year / 4) + 2) / 3);
  const N = N1 - N2 * N3 + day - 30;
  const lngHour = lon / 15;
  const t = N + ((rising ? 6 : 18) - lngHour) / 24;
  const M = 0.9856 * t - 3.289;
  let L = M + 1.916 * Math.sin((M * Math.PI) / 180) + 0.02 * Math.sin((2 * M * Math.PI) / 180) + 282.634;
  L = ((L % 360) + 360) % 360;
  let RA = (180 / Math.PI) * Math.atan(0.91764 * Math.tan((L * Math.PI) / 180));
  RA = ((RA % 360) + 360) % 360;
  RA += Math.floor(L / 90) * 90 - Math.floor(RA / 90) * 90;
  RA /= 15;
  const sinDec = 0.39782 * Math.sin((L * Math.PI) / 180);
  const cosDec = Math.cos(Math.asin(sinDec));
  const cosH =
    (Math.cos((zenith * Math.PI) / 180) - sinDec * Math.sin((lat * Math.PI) / 180)) /
    (cosDec * Math.cos((lat * Math.PI) / 180));
  if (cosH > 1 || cosH < -1) return null;
  let H = (180 / Math.PI) * Math.acos(cosH);
  if (rising) H = 360 - H;
  H /= 15;
  const UT = H + RA - 0.06571 * t - 6.622 - lngHour;
  return ((UT % 24) + 24) % 24;
}

export function deskSunLocalMinutes(lat, lon, year, month, day, rising, zenithDeg, tzMin) {
  const utc = deskSunUtcHours(lat, lon, year, month, day, rising, zenithDeg);
  if (utc == null) return null;
  let m = Math.round(utc * 60 + Number(tzMin || 0));
  m %= 1440;
  if (m < 0) m += 1440;
  return m;
}

export function isDeskAstroSolution(sol) {
  return DESK_ASTRO_IDS.has(String(sol?.solutionId || ""));
}

export function emitDeskAstroHelper() {
  return [
    "function __deskSunUtcH(lat, lon, y, m, d, rising, zenith) {",
    "  var N1 = Math.floor(275 * m / 9);",
    "  var N2 = Math.floor((m + 9) / 12);",
    "  var N3 = 1 + Math.floor((y - 4 * Math.floor(y / 4) + 2) / 3);",
    "  var N = N1 - N2 * N3 + d - 30;",
    "  var lngHour = lon / 15;",
    "  var t = N + ((rising ? 6 : 18) - lngHour) / 24;",
    "  var M = 0.9856 * t - 3.289;",
    "  var L = M + 1.916 * Math.sin(M * Math.PI / 180) + 0.020 * Math.sin(2 * M * Math.PI / 180) + 282.634;",
    "  L = ((L % 360) + 360) % 360;",
    "  var RA = (180 / Math.PI) * Math.atan(0.91764 * Math.tan(L * Math.PI / 180));",
    "  RA = ((RA % 360) + 360) % 360;",
    "  RA = RA + (Math.floor(L / 90) * 90 - Math.floor(RA / 90) * 90);",
    "  RA = RA / 15;",
    "  var sinDec = 0.39782 * Math.sin(L * Math.PI / 180);",
    "  var cosDec = Math.cos(Math.asin(sinDec));",
    "  var cosH = (Math.cos(zenith * Math.PI / 180) - (sinDec * Math.sin(lat * Math.PI / 180))) / (cosDec * Math.cos(lat * Math.PI / 180));",
    "  if (cosH > 1 || cosH < -1) return null;",
    "  var H = (180 / Math.PI) * Math.acos(cosH);",
    "  if (rising) H = 360 - H;",
    "  H = H / 15;",
    "  var UT = H + RA - 0.06571 * t - 6.622 - lngHour;",
    "  return ((UT % 24) + 24) % 24;",
    "}",
  ].join("\n");
}

/**
 * Баг: native setValue (dev[]=) yield'ит. Нельзя:
 * — try/catch вокруг записи; 17 записей в одном then/when-проходе;
 * — setTimeout/startTimer в том же колбэке, что и dev[]=;
 * — when: function (обёртка lib.js try) на пачке правил.
 * Рабочий эталон щита — климат: setInterval(step), в step одна запись, без try.
 */
function jsCellVal(raw, switchLike) {
  const s = String(raw || "").trim();
  if (s === "true" || s === "false") return s;
  if (switchLike) return Number(s) > 0 ? "true" : "false";
  const n = Number(s);
  return Number.isFinite(n) ? String(n) : "false";
}

function lineToDevJob(line) {
  const virt = /^dev\["form_logic_os"\]\[("(?:\\.|[^"\\])*")\] = (.+);$/.exec(line);
  if (virt) {
    const cell = JSON.parse(virt[1]);
    const expr = virt[2].trim();
    const switchLike = expr === "true" || expr === "false";
    return { device: "form_logic_os", control: cell, value: jsCellVal(expr, switchLike) };
  }
  const act = /^wbActuatorSet\("([^"]+)",\s*([^,]+),/.exec(line);
  if (!act) return null;
  const cell = act[1];
  const slash = cell.indexOf("/");
  if (slash <= 0) return null;
  return {
    device: cell.slice(0, slash),
    control: cell.slice(slash + 1),
    value: jsCellVal(act[2], /\/K\d+$/i.test(cell)),
  };
}

function jobsFor(targets, pct) {
  return targets.flatMap((t) =>
    wbActuatorSetLines(pathOf(t), pct, "astro", 55).map(lineToDevJob).filter(Boolean),
  );
}

function stepBranch(jobs, kind, iVar) {
  if (!jobs.length) return "";
  const body = jobs.map((j, n) => {
    const cond = n === 0 ? `if (${iVar} === 0)` : `else if (${iVar} === ${n})`;
    return `    ${cond} dev[${esc(j.device)}][${esc(j.control)}] = ${j.value};`;
  });
  return ["  if (" + kind + ") {", ...body, "  }"].join("\n");
}

function nightLoads(sol, targets) {
  const mode = String(sol?.params?.nightOff || "none").toLowerCase();
  const picked = (Array.isArray(sol?.nightTargets) ? sol.nightTargets : []).filter((t) => pathOf(t));
  if (mode === "all") return targets;
  if (mode === "some" || picked.length) return picked.length ? picked : [];
  return [];
}

export function emitDeskAstro(sol) {
  if (!isDeskAstroSolution(sol)) return "";
  const targets = (sol.targets || []).filter((t) => pathOf(t));
  if (!targets.length) return "";
  const lat = Math.max(-89.9, Math.min(89.9, num(sol.params, "lat", 55.75)));
  const lon = Math.max(-180, Math.min(180, num(sol.params, "lon", 37.62)));
  const offsetOn = clampOffset(num(sol.params, "offsetOn", num(sol.params, "offsetMin", -15)));
  const offsetOff = clampOffset(num(sol.params, "offsetOff", 15));
  const zenith = String(sol.params?.event || "sunset").toLowerCase() === "dusk" ? 96 : 90.833;
  const fallback = clampPct(sol.params?.level, 100);
  const night = nightLoads(sol, targets);
  const nightMin = Math.max(0, Math.min(23, Math.round(num(sol.params, "nightHh", 0)))) * 60
    + Math.max(0, Math.min(59, Math.round(num(sol.params, "nightMm", 0))));
  const id = "desk_sol_" + sol.id + "_astro";
  const safe = String(sol.id || "").replace(/[^a-zA-Z0-9_]/g, "_");
  const onS = "_desk_astro_on_" + safe;
  const offS = "_desk_astro_off_" + safe;
  const nS = "_desk_astro_n_" + safe;
  const iVar = "_desk_astro_i_" + safe;
  const kVar = "_desk_astro_k_" + safe;
  const stepFn = "__deskAstroStep_" + safe;
  const onJobs = jobsFor(targets, fallback);
  const offJobs = jobsFor(targets, 0);
  const nightJobList = night.length ? jobsFor(night, 0) : [];
  const stepBody = [
    `  if (${iVar} < 0) return;`,
    `  var i = ${iVar};`,
    stepBranch(onJobs, kVar + " === 0", "i"),
    stepBranch(offJobs, kVar + " === 1", "i"),
    nightJobList.length ? stepBranch(nightJobList, kVar + " === 2", "i") : "",
    `  ${iVar} = i + 1;`,
    `  if (${kVar} === 0 && ${iVar} >= ${onJobs.length}) ${iVar} = -1;`,
    `  else if (${kVar} === 1 && ${iVar} >= ${offJobs.length}) ${iVar} = -1;`,
    nightJobList.length
      ? `  else if (${kVar} === 2 && ${iVar} >= ${nightJobList.length}) ${iVar} = -1;`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  const lines = [`var ${onS} = "";`, `var ${offS} = "";`, `var ${iVar} = -1;`, `var ${kVar} = 0;`];
  if (nightJobList.length) lines.push(`var ${nS} = "";`);
  lines.push(
    `function ${stepFn}() {`,
    stepBody,
    "}",
    `setInterval(${stepFn}, 150);`,
    `defineRule(${esc(id)}, {`,
    `  cron: "* * * * *",`,
    "  then: function () {",
    "    var now = new Date();",
    "    var y = now.getFullYear();",
    "    var mo = now.getMonth() + 1;",
    "    var d = now.getDate();",
    "    var day = y + '-' + mo + '-' + d;",
    "    var nowMin = now.getHours() * 60 + now.getMinutes();",
    "    var tz = -now.getTimezoneOffset();",
    `    var setH = __deskSunUtcH(${lat}, ${lon}, y, mo, d, false, ${zenith});`,
    `    var riseH = __deskSunUtcH(${lat}, ${lon}, y, mo, d, true, ${zenith});`,
    "    if (setH == null || riseH == null) return;",
    `    var onMin = ((Math.round(setH * 60 + tz) + ${offsetOn}) % 1440 + 1440) % 1440;`,
    `    var offMin = ((Math.round(riseH * 60 + tz) + ${offsetOff}) % 1440 + 1440) % 1440;`,
    "    if (nowMin >= onMin) {",
    `      if (${onS} !== day) {`,
    `        ${onS} = day;`,
        `        ${kVar} = 0;`,
        `        ${iVar} = 0;`,
    "      }",
    "    } else if (nowMin >= offMin) {",
    `      if (${offS} !== day) {`,
    `        ${offS} = day;`,
        `        ${kVar} = 1;`,
        `        ${iVar} = 0;`,
    "      }",
  );
  if (nightJobList.length) {
    lines.push(
      `    } else if (nowMin >= ${nightMin}) {`,
      `      if (${nS} !== day) {`,
      `        ${nS} = day;`,
        `        ${kVar} = 2;`,
        `        ${iVar} = 0;`,
      "      }",
    );
  }
  lines.push(
    "    }",
    "  }",
    "});",
  );
  return lines.join("\n");
}
