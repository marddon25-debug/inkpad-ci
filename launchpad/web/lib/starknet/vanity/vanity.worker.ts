// Starknet vanity grinder, one Web Worker of a pool (StarkTools "Vanity address"). It grinds a contract-address SALT
// (public data, no key involved) with lib/starknet/vanity/engine.ts, from its own random 248-bit start, so workers and
// tabs never overlap. The page re-derives every hit with starknet.js before it shows it.
import { grinder, type GrindSpec } from "./engine";

let era = 0;

interface Start { type: "start"; spec: { kind: GrindSpec["kind"]; caller: string; deployer: string; classHash: string; ctorHash: string; prefix: string; suffix: string }; start: string }

function run(m: Start, mine: number) {
  const spec: GrindSpec = {
    kind: m.spec.kind, caller: BigInt(m.spec.caller), deployer: BigInt(m.spec.deployer), classHash: BigInt(m.spec.classHash),
    ctorHash: BigInt(m.spec.ctorHash), prefix: m.spec.prefix.toLowerCase(), suffix: m.spec.suffix.toLowerCase(),
  };
  const g = grinder(spec);
  let at = BigInt(m.start), tried = 0, last = performance.now(), lastTried = 0;
  const CHUNK = 512;
  const step = () => {
    if (mine !== era) return;
    const hit = g.run(at, CHUNK);
    if (hit) { postMessage({ type: "found", salt: "0x" + hit.salt.toString(16), address: "0x" + hit.address.toString(16).padStart(64, "0"), tried: tried + Number(hit.salt - at) + 1 }); return; }
    at += BigInt(CHUNK); tried += CHUNK;
    const now = performance.now();
    if (now - last >= 500) { postMessage({ type: "progress", tried, perSecond: Math.round(((tried - lastTried) / (now - last)) * 1000) }); last = now; lastTried = tried; }
    setTimeout(step, 0);
  };
  step();
}

self.onmessage = (e: MessageEvent<Start | { type: "stop" }>) => {
  const m = e.data;
  if (m.type === "stop") { era++; return; }
  const mine = ++era;
  try { run(m, mine); }
  catch (err) { postMessage({ type: "error", message: err instanceof Error ? err.message : "The vanity worker failed." }); }
};
export {};
