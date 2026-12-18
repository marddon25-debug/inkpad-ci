// V3LP allowlist window: the creator adds/removes buyers via pad.setAllowlisted (creator-only,
// only while the window is open) and may end it early with pad.endAllowlist. Pure helpers are
// testable offline; the wallet calls load wagmi lazily.
import { getAddress, type Address } from "viem";
import { parseAddressList } from "@/lib/addressList";
import { launchpadAbi } from "@/lib/generated/launchpad.abi";

export const ALLOWLIST_MAX = 500;
export const ALLOWLIST_CHUNK = 150;

export interface AllowlistParse { wallets: Address[]; bad: string[]; badCount: number; overMax: boolean }

/** One per line, or comma/space separated; deduped; capped at ALLOWLIST_MAX. */
export function parseAllowlist(text: string): AllowlistParse {
  const p = parseAddressList((text || "").replace(/[ \t]+/g, "\n"));
  const wallets = p.valid.map((a) => getAddress(a.toLowerCase()));
  return { wallets: wallets.slice(0, ALLOWLIST_MAX), bad: p.invalid, badCount: p.invalidCount, overMax: wallets.length > ALLOWLIST_MAX };
}

export function chunkWallets<T>(list: T[], size = ALLOWLIST_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export function setAllowlistedCall(pad: Address, token: Address, who: Address[], v: boolean) {
  return { address: pad, abi: launchpadAbi, functionName: "setAllowlisted" as const, args: [token, who, v] as const };
}
export function endAllowlistCall(pad: Address, token: Address) {
  return { address: pad, abi: launchpadAbi, functionName: "endAllowlist" as const, args: [token] as const };
}

export type ChunkStatus = "pending" | "sending" | "done" | "failed";

/** Sends each not-yet-done chunk in order; failed chunks stay "failed" for a retry. */
export async function runAllowlistChunks(
  chunks: Address[][], status: ChunkStatus[], send: (who: Address[]) => Promise<void>,
  onProgress: (s: ChunkStatus[]) => void,
): Promise<ChunkStatus[]> {
  const s = [...status];
  for (let i = 0; i < chunks.length; i++) {
    if (s[i] === "done") continue;
    s[i] = "sending"; onProgress([...s]);
    try { await send(chunks[i]); s[i] = "done"; } catch { s[i] = "failed"; }
    onProgress([...s]);
  }
  return s;
}

async function wagmi() {
  const [{ writeContract, waitForTransactionReceipt, readContract, getAccount, switchChain }, { wagmiConfig }, { getChain }] = await Promise.all([
    import("wagmi/actions"), import("@/lib/wagmi"), import("@/lib/chains"),
  ]);
  return { writeContract, waitForTransactionReceipt, readContract, getAccount, switchChain, wagmiConfig, getChain };
}

async function sendCall(chainKey: string, call: ReturnType<typeof setAllowlistedCall> | ReturnType<typeof endAllowlistCall>) {
  const w = await wagmi();
  const cfg = w.getChain(chainKey as any);
  if (w.getAccount(w.wagmiConfig).chainId !== cfg.chainId) await w.switchChain(w.wagmiConfig, { chainId: cfg.chainId });
  const hash = await w.writeContract(w.wagmiConfig, { chainId: cfg.chainId, ...(call as any) });
  const r = await w.waitForTransactionReceipt(w.wagmiConfig, { hash, chainId: cfg.chainId });
  if (r.status !== "success") throw new Error("reverted");
}

export async function padOf(chainKey: string): Promise<Address> {
  const w = await wagmi();
  return w.getChain(chainKey as any).contracts.launchpad as Address;
}

export async function setAllowlistedClient(chainKey: string, token: Address, who: Address[], v: boolean) {
  await sendCall(chainKey, setAllowlistedCall(await padOf(chainKey), token, who, v));
}
export async function endAllowlistClient(chainKey: string, token: Address) {
  await sendCall(chainKey, endAllowlistCall(await padOf(chainKey), token));
}

/** Unix seconds the window ends (0 = never armed). */
export async function readAllowlistUntil(chainKey: string, token: Address): Promise<number> {
  const w = await wagmi();
  const { launchTokenAbi } = await import("@/lib/generated/launchToken.abi");
  const cfg = w.getChain(chainKey as any);
  return Number(await w.readContract(w.wagmiConfig, { chainId: cfg.chainId, address: token, abi: launchTokenAbi, functionName: "allowlistUntil" }));
}
