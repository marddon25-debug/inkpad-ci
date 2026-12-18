"use client";
// Plays an alert sound (lib/starknet/alertSounds.ts) with Web Audio: no files, one shared audio context that the
// first click or key press on the page unlocks (browsers block sound before any interaction).
import { SOUND_NOTES, type AlertSoundId } from "@/lib/starknet/alertSounds";

let ctx: AudioContext | null = null;
function audio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!ctx) {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    try { ctx = new Ctx(); } catch { return null; }
  }
  if (ctx.state === "suspended") void ctx.resume().catch(() => {});
  return ctx;
}
if (typeof window !== "undefined") {
  const unlock = () => { audio(); window.removeEventListener("pointerdown", unlock); window.removeEventListener("keydown", unlock); };
  window.addEventListener("pointerdown", unlock); window.addEventListener("keydown", unlock);
}

let lastAt = 0;
export function playAlertSound(id: AlertSoundId, volume = 0.08): void {
  if (id === "none" || id === "auto") return;
  const c = audio(); if (!c) return;
  const now = Date.now(); if (now - lastAt < 250) return; // a burst of alerts plays once, not as noise
  lastAt = now;
  try {
    const t0 = c.currentTime + 0.01;
    for (const nt of SOUND_NOTES[id]) {
      const o = c.createOscillator(), g = c.createGain();
      o.type = nt.wave; o.frequency.value = nt.f;
      const v = nt.wave === "square" || nt.wave === "sawtooth" ? volume * 0.5 : volume;
      g.gain.setValueAtTime(0, t0 + nt.at);
      g.gain.linearRampToValueAtTime(v, t0 + nt.at + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + nt.at + nt.len);
      o.connect(g); g.connect(c.destination);
      o.start(t0 + nt.at); o.stop(t0 + nt.at + nt.len + 0.02);
    }
  } catch { /* no audio */ }
}

/** Speaks an alert out loud (owner 2026-12-12: "starknet price on the bundle dashboard needs to be with voice alert").
 *  Browser speech, no service or key. A new alert cuts the one still speaking so voices never pile up. */
export function speakAlert(text: string): void {
  try {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const s = window.speechSynthesis;
    if (s.speaking || s.pending) s.cancel();
    // Chrome pauses its speech queue after a while in a background tab and can leave it paused: resume first
    if (s.paused) s.resume();
    const u = new SpeechSynthesisUtterance(text.replace(/0x[0-9a-fA-F]{4,}(…|\.\.\.)?[0-9a-fA-F]*/g, "a wallet").replace(/\$([0-9][0-9.,]*)\s*([KMB])?/g, (_m, n: string, u?: string) => `${n}${u === "K" ? " thousand" : u === "M" ? " million" : u === "B" ? " billion" : ""} dollars`).replace(/\s+/g, " ").slice(0, 160));
    u.rate = 1.05; u.pitch = 1; u.volume = 1; u.lang = "en-US";
    const v = englishVoice(); if (v) u.voice = v;
    // a cancel right before speak can swallow the new line in Chrome: speak on the next tick
    setTimeout(() => { try { s.speak(u); } catch { /* no speech */ } }, 60);
  } catch { /* no speech here */ }
}

let voice: SpeechSynthesisVoice | null | undefined;
function englishVoice(): SpeechSynthesisVoice | null {
  if (voice !== undefined && voice !== null) return voice;
  const all = typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis.getVoices() : [];
  if (!all.length) return null; // voices load late in Chrome; the browser default is used until then
  voice = all.find((v) => v.lang === "en-US" && v.localService) ?? all.find((v) => v.lang?.startsWith("en") && v.localService) ?? all.find((v) => v.lang?.startsWith("en")) ?? null;
  return voice;
}
if (typeof window !== "undefined" && "speechSynthesis" in window) {
  try { window.speechSynthesis.onvoiceschanged = () => { voice = undefined; englishVoice(); }; } catch { /* ignore */ }
}

/** One click to hear what an alert sounds like: the sound, then the spoken line (owner 2026-12-12). */
export function testAlert(sound: boolean, voiceOn: boolean): void {
  if (sound) playAlertSound("newHolder");
  if (voiceOn) speakAlert("Test alert. New holder. Bought 250 dollars. STRK up: price goes above your level.");
}
