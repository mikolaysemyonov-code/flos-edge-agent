/**
 * Карточки Ecler: в rules stub, JSON-RPC шлёт агент.
 */
export const DESK_AUDIO_IDS = new Set(["audio_preset", "audio_volume", "audio_stop", "audio_toggle", "audio_volume_hold"]);

export function isDeskAudioSolution(sol) {
  return DESK_AUDIO_IDS.has(String(sol?.solutionId || ""));
}

export function emitDeskAudio(sol) {
  if (!isDeskAudioSolution(sol)) return "";
  return "// аудио в агенте, не setInterval в wb-rules\n// " + sol.solutionId + "\n";
}
