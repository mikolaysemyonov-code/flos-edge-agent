/**
 * Ворота на щит: то, что уже роняло WB7 (таймер в rules, Open+Close в одном then).
 */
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
