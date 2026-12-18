// ALERT SOUNDS (owner 2026-12-12: "alerts need to be with sounds, all alerts .. and different they need to be").
// Every alert kind has its own short tone pattern, so the owner can tell a buy from a sell, a new holder, a big buy,
// an insider sell or a STRK price alert without looking. Pure data here; lib/client/alertSound.ts plays it.
export const ALERT_SOUNDS = ["auto", "buy", "sell", "newHolder", "bigBuy", "whaleSell", "insider", "strkUp", "strkDown", "zone", "none"] as const;
export type AlertSoundId = (typeof ALERT_SOUNDS)[number];

export const ALERT_SOUND_NAMES: Record<AlertSoundId, string> = {
  auto: "Automatic (by alert type)", buy: "Buy: two rising notes", sell: "Sell: two falling notes",
  newHolder: "New holder: three-note chime", bigBuy: "Big buy: bright fanfare", whaleSell: "Big sell: low double pulse",
  insider: "DEV / insider: fast alarm", strkUp: "STRK up: rising sweep", strkDown: "STRK down: falling sweep",
  zone: "Zone: bell", none: "No sound",
};

/** One note: frequency Hz, start offset s, length s, waveform. */
export interface Note { f: number; at: number; len: number; wave: "sine" | "triangle" | "square" | "sawtooth" }
const n = (f: number, at: number, len: number, wave: Note["wave"] = "sine"): Note => ({ f, at, len, wave });

export const SOUND_NOTES: Record<Exclude<AlertSoundId, "auto" | "none">, Note[]> = {
  buy: [n(660, 0, 0.11), n(880, 0.12, 0.16)],
  sell: [n(587, 0, 0.11, "triangle"), n(392, 0.12, 0.18, "triangle")],
  newHolder: [n(784, 0, 0.1), n(988, 0.11, 0.1), n(1319, 0.22, 0.22)],
  bigBuy: [n(523, 0, 0.09, "triangle"), n(659, 0.09, 0.09, "triangle"), n(784, 0.18, 0.09, "triangle"), n(1047, 0.27, 0.3, "triangle")],
  whaleSell: [n(196, 0, 0.16, "sawtooth"), n(196, 0.24, 0.22, "sawtooth")],
  insider: [n(1200, 0, 0.07, "square"), n(900, 0.09, 0.07, "square"), n(1200, 0.18, 0.07, "square"), n(900, 0.27, 0.07, "square")],
  strkUp: [n(440, 0, 0.08), n(554, 0.07, 0.08), n(659, 0.14, 0.08), n(880, 0.21, 0.2)],
  strkDown: [n(880, 0, 0.08), n(659, 0.07, 0.08), n(554, 0.14, 0.08), n(440, 0.21, 0.2)],
  zone: [n(1047, 0, 0.5), n(1568, 0, 0.35)],
};

/** The sound a holder alert plays: the rule's own choice, or (auto) one picked from what happened. */
export function holderAlertSound(rule: { sound?: AlertSoundId; size?: { min: number | null } }, hit: { side: "buy" | "sell"; insider?: boolean; allocation?: boolean; newBuyer?: boolean; valueUsd: number | null }): AlertSoundId {
  if (rule.sound && rule.sound !== "auto") return rule.sound;
  if (hit.side === "sell" && (hit.insider || hit.allocation)) return "insider";
  if (hit.side === "sell") return (hit.valueUsd ?? 0) >= 500 ? "whaleSell" : "sell";
  if (hit.newBuyer) return "newHolder";
  return (hit.valueUsd ?? 0) >= Math.max(100, rule.size?.min ?? 0) ? "bigBuy" : "buy";
}

/** The sound a STRK price alert plays. */
export function strkAlertSound(kind: "enter" | "exit" | "crossUp" | "crossDown" | "move", movedUp: boolean): AlertSoundId {
  if (kind === "enter" || kind === "exit") return "zone";
  if (kind === "crossUp") return "strkUp";
  if (kind === "crossDown") return "strkDown";
  return movedUp ? "strkUp" : "strkDown";
}
