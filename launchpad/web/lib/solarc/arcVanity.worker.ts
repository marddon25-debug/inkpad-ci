// Arc (EVM) vanity grinder, one Web Worker of a pool (the public /tools page). It walks k = base + offset
// by point addition from a DERIVED base key, so a hit is just an offset: the page recomputes the key from
// the visitor's own seed (lib/solarc/plan.ts keyPlus) and checks it before keeping it, and the offset is the
// wallet's recovery code. The base is secret material and stays inside this tab. Batches of 256 points are normalised with ONE field inversion
// (Montgomery's trick, ProjectivePoint.normalizeZ), so each candidate costs a point add and a keccak.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";

const P = secp256k1.ProjectivePoint;
const HEX = "0123456789abcdef";
let running = false;
let era = 0;

function grind(baseKey: string, start: bigint, prefix: string, suffix: string, mine: number) {
  const N = secp256k1.CURVE.n;
  let offset = start;
  let point = P.BASE.multiply(((BigInt(baseKey) + offset) % N) || 1n);
  let tried = 0, last = performance.now(), lastTried = 0;
  const step = () => {
    if (!running || mine !== era) return;
    const batch: InstanceType<typeof P>[] = [];
    for (let i = 0; i < 256; i++) { batch.push(point); point = point.add(P.BASE); }
    const affine = P.normalizeZ(batch);
    for (let i = 0; i < affine.length; i++) {
      const raw = affine[i].toRawBytes(false);
      const h = keccak_256(raw.subarray(1));
      let addr = "";
      for (let j = 12; j < 32; j++) addr += HEX[h[j] >> 4] + HEX[h[j] & 15];
      if (addr.startsWith(prefix) && addr.endsWith(suffix)) {
        running = false;
        postMessage({ type: "found", offset: (offset + BigInt(i)).toString(), address: `0x${addr}`, tried: tried + i + 1 });
        return;
      }
    }
    offset += 256n; tried += 256;
    const now = performance.now();
    if (now - last >= 300) { postMessage({ type: "progress", tried, perSecond: Math.round(((tried - lastTried) / (now - last)) * 1000) }); last = now; lastTried = tried; }
    setTimeout(step, 0);
  };
  step();
}

self.onmessage = (e: MessageEvent<{ type: "start"; baseKey: string; start: string; prefix: string; suffix: string } | { type: "stop" }>) => {
  const m = e.data;
  if (m.type === "stop") { running = false; era++; return; }
  if (running) return;
  running = true;
  try { grind(m.baseKey, BigInt(m.start), m.prefix.toLowerCase(), m.suffix.toLowerCase(), ++era); }
  catch (err) { running = false; postMessage({ type: "error", message: err instanceof Error ? err.message : "The vanity worker failed." }); }
};
export {};
