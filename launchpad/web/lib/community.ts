// Token communities: a wallet joins a token's community by signing a message (no transaction, no
// gas). Shared by the server (verification, storage keys) and the client (what the wallet signs).
// A community is per (terminal chain, token), so it exists for every token the terminal serves.
import { getAddress, sha256, stringToBytes } from "viem";
import { CHAINS } from "./chains";
import { feltHex } from "./terminalGt";
import { isSolanaAddress } from "./terminalSol";
import { isMoveTerminalChain, moveAddr, moveTokenId } from "./terminalMove";
import { indexedChain, tokenId } from "./terminalChains";

/** How far a signed join/leave may be from the server's clock (ms): it also bounds replays. */
export const COMMUNITY_CLOCK_SKEW = 10 * 60_000;
export const MAX_SYMBOL = 32;

/** The canonical (chain, token) of a community, or null when the pair is not one the terminal serves. */
export function communityId(chain: string, token: string): { chain: string; token: string; key: string } | null {
  const c = String(chain ?? "").trim();
  const t = String(token ?? "").trim();
  let tok = "";
  if (c === "starknet") tok = feltHex(t);
  else if (c === "solana") tok = isSolanaAddress(t) ? t : "";
  else if (isMoveTerminalChain(c)) tok = moveTokenId(t);
  else if (indexedChain(c)) tok = tokenId(indexedChain(c)!.kind, t);
  else if (CHAINS.some((x) => x.key === c && x.kind !== "move")) tok = /^0x[0-9a-fA-F]{40}$/.test(t) ? t.toLowerCase() : "";
  if (!tok) return null;
  return { chain: c, token: tok, key: `${c}|${tok}` };
}

export type CommunityAction = "join" | "leave";

// ── Wallets: who can join (any community, whatever chain its token is on) ────────────────────

export type WalletKind = "evm" | "solana" | "sui" | "aptos" | "starknet";
export const WALLET_KINDS: WalletKind[] = ["evm", "solana", "sui", "aptos", "starknet"];
export const WALLET_LABEL: Record<WalletKind, string> = { evm: "EVM", solana: "Solana", sui: "Sui", aptos: "Aptos", starknet: "Starknet" };
export const isWalletKind = (v: unknown): v is WalletKind => typeof v === "string" && (WALLET_KINDS as string[]).includes(v);

/** A wallet's member id: EVM stays the bare lowercase address (the ids stored before other
 *  wallets existed), the rest are prefixed, because a Sui address and a Starknet one are both
 *  64 hex digits and must never be the same member. "" when the address is not that kind's. */
export function memberId(kind: WalletKind, address: string): string {
  const a = String(address ?? "").trim();
  if (kind === "evm") return /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : "";
  if (kind === "solana") return isSolanaAddress(a) ? `sol:${a}` : "";
  if (kind === "sui") return /^0x[0-9a-fA-F]{1,64}$/.test(a) ? `sui:${moveAddr(a)}` : "";
  if (kind === "aptos") return /^0x[0-9a-fA-F]{1,64}$/.test(a) ? `apt:${moveAddr(a)}` : "";
  const f = feltHex(a);
  return f ? `stark:${f}` : "";
}

/** The kind and address behind a member id. */
export function parseMemberId(id: string): { kind: WalletKind; address: string } | null {
  if (/^0x[0-9a-f]{40}$/.test(id)) return { kind: "evm", address: getAddress(id) };
  if (id.startsWith("sol:")) return { kind: "solana", address: id.slice(4) };
  if (id.startsWith("sui:")) return { kind: "sui", address: id.slice(4) };
  if (id.startsWith("apt:")) return { kind: "aptos", address: id.slice(4) };
  if (id.startsWith("stark:")) return { kind: "starknet", address: id.slice(6) };
  return null;
}

/** How a member id is shown and signed: EVM checksummed, the rest as their chain writes them. */
export const memberDisplay = (id: string): string => parseMemberId(id)?.address ?? id;

/** The exact text a wallet signs to join or leave. Mirrored nowhere else: both sides call this. */
export function communityMessage(f: { wallet: string; chain: string; token: string; action: CommunityAction; at: number; walletKind?: WalletKind }): string {
  const kind = f.walletKind ?? "evm";
  const id = memberId(kind, f.wallet);
  if (!id) throw new Error(`not a ${WALLET_LABEL[kind]} address`);
  return [
    `Pad community ${f.action}`,
    `wallet: ${memberDisplay(id)}`,
    ...(kind === "evm" ? [] : [`wallet type: ${kind}`]),
    `chain: ${f.chain}`,
    `token: ${f.token}`,
    `at: ${f.at}`,
    "No transaction, no gas: this only records your membership.",
  ].join("\n");
}

/** Starknet wallets sign SNIP-12 typed data, not text. Its message carries the action, the
 *  community chain and a SHA-256 digest (first 31 bytes, a valid felt) of `communityMessage`,
 *  so it binds exactly the same facts; the server rebuilds both from the canonical inputs. */
export function starknetTypedData(text: string, action: CommunityAction, chain: string) {
  const digest = "0x" + sha256(stringToBytes(text)).slice(2, 64); // 31 bytes
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      Membership: [
        { name: "action", type: "shortstring" },
        { name: "community", type: "shortstring" },
        { name: "digest", type: "felt" },
      ],
    },
    primaryType: "Membership",
    domain: { name: "Pad", version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { action: `community ${action}`, community: chain.slice(0, 31), digest },
  } as const;
}

/** Aptos wallets (AIP-62 `aptos:signMessage`) sign a "full message" they assemble themselves:
 *  "APTOS", then optional address / application / chainId lines, then `message: <text>` and
 *  `nonce: <nonce>` LAST. The nonce is the signed `at`. True when `full` is exactly that shape
 *  around our text, so a signature over it binds the same facts as the text alone. */
export function aptosMessageOk(full: unknown, text: string, nonce: string): boolean {
  if (typeof full !== "string" || full.length > 4096 || !full.startsWith("APTOS\n")) return false;
  const tail = `message: ${text}\nnonce: ${nonce}`;
  if (!full.endsWith(tail)) return false;
  const head = full.slice("APTOS\n".length, full.length - tail.length);
  if (!head) return true;
  if (!head.endsWith("\n")) return false;
  const lines = head.slice(0, -1).split("\n");
  const order = ["address", "application", "chainId"];
  let last = -1;
  for (const l of lines) {
    const i = order.indexOf(l.slice(0, l.indexOf(":")));
    if (i <= last || !/^[a-zA-Z]+: [^\n]{1,200}$/.test(l)) return false;
    last = i;
  }
  return true;
}

/** A display symbol for the directory, bounded and stripped of control characters. */
export function cleanSymbol(v: unknown): string {
  return String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, MAX_SYMBOL);
}

// ── Buy alerts (client-side, per viewer) ─────────────────────────────────────────────────────

export interface AlertPrefs {
  on: boolean;
  /** Only buys at least this large (USD). */
  minUsd: number;
}
export const DEFAULT_ALERTS: AlertPrefs = { on: false, minUsd: 100 };
export const alertsKey = (key: string) => `pad:community:alerts:v1:${key}`;

export function parseAlertPrefs(raw: string | null): AlertPrefs {
  try {
    const v = JSON.parse(raw ?? "");
    const minUsd = Number(v?.minUsd);
    return { on: v?.on === true, minUsd: Number.isFinite(minUsd) && minUsd >= 0 && minUsd <= 1e9 ? minUsd : DEFAULT_ALERTS.minUsd };
  } catch {
    return { ...DEFAULT_ALERTS };
  }
}

/** Buys newer than `since` (unix s) at or above the threshold, oldest first, for alerting. */
export function newBuys<T extends { time: number; side: string; valueUsd: number; txHash: string }>(trades: T[], since: number, minUsd: number, seen: Set<string>): T[] {
  return trades.filter((t) => t.side === "buy" && t.time > since && t.valueUsd >= minUsd && !seen.has(`${t.txHash}|${t.time}|${t.valueUsd}`));
}
export const tradeKey = (t: { txHash: string; time: number; valueUsd: number }) => `${t.txHash}|${t.time}|${t.valueUsd}`;

// ── Membership state (pure; the server stores it, tests drive it) ──────────────────────────────

/** Members per community kept in one blob (about 60 bytes each, well under a KV value limit). */
export const MAX_MEMBERS = 5_000;
const RECENT = 50;
const communityError = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

export interface CommunityStore {
  chain: string;
  token: string;
  symbol: string;
  /** wallet (lowercase) -> the signed `at` of its join */
  members: Record<string, number>;
  /** wallet (lowercase) -> the signed `at` of its leave, kept COMMUNITY_CLOCK_SKEW */
  left: Record<string, number>;
  /** newest first */
  recent: { wallet: string; at: number }[];
}

/** Pure state transition, exported for tests. Returns the next store and whether it changed. */
export function applyAction(
  s: CommunityStore,
  a: { wallet: string; action: CommunityAction; at: number; symbol?: string },
  now: number,
): { next: CommunityStore; changed: boolean } {
  // `wallet` is a canonical member id (memberId): never re-case it, base58 is case-sensitive.
  const w = a.wallet;
  // Tombstones older than the clock window can no longer be beaten by a replay: prune them.
  for (const [k, t] of Object.entries(s.left)) if (now - t > COMMUNITY_CLOCK_SKEW) delete s.left[k];
  if (a.symbol && !s.symbol) s.symbol = cleanSymbol(a.symbol);
  if (a.action === "join") {
    if (w in s.members) return { next: s, changed: false };
    if (s.left[w] !== undefined && a.at <= s.left[w]) throw communityError("that join is older than your last leave: sign again");
    if (Object.keys(s.members).length >= MAX_MEMBERS) throw communityError("this community is full", 409);
    s.members[w] = a.at;
    delete s.left[w];
    s.recent = [{ wallet: w, at: a.at }, ...s.recent.filter((r) => r.wallet !== w)].slice(0, RECENT);
    return { next: s, changed: true };
  }
  if (!(w in s.members)) return { next: s, changed: false };
  if (a.at <= s.members[w]) throw communityError("that leave is older than your join: sign again");
  delete s.members[w];
  s.left[w] = a.at;
  s.recent = s.recent.filter((r) => r.wallet !== w);
  return { next: s, changed: true };
}

