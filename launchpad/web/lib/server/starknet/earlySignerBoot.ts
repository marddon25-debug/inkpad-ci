// Node only, and NOT `import "server-only"` (instrumentation.ts is not compiled under the react-server condition).
// Says once at boot WHICH key signs STARKPad v7 early-buy permits (lib/server/starknet/earlyBuy.ts): its source
// variable and its EVM ADDRESS, never the key. The fallback to ALLOC_SIGNER_KEY is kept as is (snap12 audit L5: one key
// then signs in two domains), so the log makes it visible. Silent while v7 / its early signer is not configured.
import { V7 } from "../../starknet/v7";
import { earlySignerAddress } from "../../starknet/earlyPermit";

type Env = Record<string, string | undefined>;
const KEY = /^(0x)?[0-9a-fA-F]{64}$/;

/** Which variable the early-buy signer key comes from and its address (pure: no key in the result). null = none set. */
export function earlySignerInfo(env: Env, expected: string | undefined): { source: "STARKPAD_EARLY_SIGNER_KEY" | "ALLOC_SIGNER_KEY"; address: string; matches: boolean } | null {
  // exactly earlyBuy.ts signerKey(): STARKPAD_EARLY_SIGNER_KEY if set at all, else ALLOC_SIGNER_KEY
  const source = env.STARKPAD_EARLY_SIGNER_KEY ? "STARKPAD_EARLY_SIGNER_KEY" : env.ALLOC_SIGNER_KEY ? "ALLOC_SIGNER_KEY" : null;
  const k = (env.STARKPAD_EARLY_SIGNER_KEY || env.ALLOC_SIGNER_KEY || "").trim();
  if (!source || !KEY.test(k)) return null;
  const address = earlySignerAddress((k.startsWith("0x") ? k : `0x${k}`) as `0x${string}`);
  return { source, address, matches: !!expected && address.toLowerCase() === expected.toLowerCase() };
}

let said = false;
export function bootEarlySignerLog(env: Env = process.env): void {
  if (said || !V7?.earlySigner) return;
  said = true;
  try {
    const i = earlySignerInfo(env, V7.earlySigner);
    if (!i) console.warn("[starknet] early-buy signer: no key set (STARKPAD_EARLY_SIGNER_KEY / ALLOC_SIGNER_KEY): early-buy permits are off");
    else console.log(`[starknet] early-buy signer: ${i.source} -> ${i.address}${i.matches ? "" : ` (NOT the locker's early signer ${V7.earlySigner}: permits are refused)`}${i.source === "ALLOC_SIGNER_KEY" ? " (fallback: the allocation-permit key)" : ""}`);
  } catch {
    /* a log line only */
  }
}
