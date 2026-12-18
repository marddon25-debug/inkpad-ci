// ONE recipient check for every form that sends funds or tokens to a typed or pasted address (owner 2026-11-02, after a
// 2% $UNIPAD allocation sent to Hardhat account #0 0xf39F…2266 was swept within a block). Two layers:
//   1. `recipientBlockReason` (sync, no network): addresses that must never receive anything - wallets whose private key
//      is public (dev-tool mnemonics, keys 1..1000: lib/generated/publicKeyWallets.ts), zero / dead / burn addresses,
//      and a known sweeper delegate. A form refuses these outright.
//   2. `checkRecipients` (one getCode per address, + two eth_calls for contracts): an EOA that carries an EIP-7702
//      delegation to code that is NOT a known official delegate (how a sweeper-controlled address looks on chain; the
//      public Hardhat #0 delegates to 0x8a67…408a), or a TOKEN or POOL contract as the recipient (sent there = usually
//      lost). These are warnings the user must acknowledge; a known sweeper delegate is a block.
// Pure + framework-free: the forms, the server and scripts/recipient-safety.test.mjs use the same code.
import { PUBLIC_KEY_PREFIXES } from "@/lib/generated/publicKeyWallets";
import { isCompromised } from "@/lib/compromisedWallets";

type Hex = `0x${string}`;
export type RecipientLevel = "ok" | "warn" | "block";
export interface RecipientVerdict { address: string; level: RecipientLevel; reason: string }

const PREFIXES = new Set(PUBLIC_KEY_PREFIXES.split(","));
const BURN = new Set([
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dead",
  "0xdead000000000000000042069420694206942069",
  "0xdeaddeaddeaddeaddeaddeaddeaddeaddeaddead",
]);

/** Official EIP-7702 delegates (audited smart-account implementations): a delegation to one of these is normal. */
export const KNOWN_DELEGATES: Readonly<Record<string, string>> = {
  "0x63c0c19a282a1b52b07dd5a65b58948a07dae32b": "MetaMask smart account (EIP7702StatelessDeleGator)",
  "0x000000009b1d0af20d8c6d0a44e162d11f9b8f00": "Uniswap wallet (Calibur)",
};
/** Delegates seen on swept public-key wallets: anything sent to an address delegating here is taken at once. */
export const SWEEPER_DELEGATES: Readonly<Record<string, string>> = {
  "0x8a67b5020ee254ef48e3b6a04927f39baf7e408a": "the sweeper on the public Hardhat/Anvil wallets",
};
/** That sweeper's collector (where it forwards everything) and controller (its tx.origin backdoor), read from its
 *  bytecode on Base, Arc and Ethereum (audit 2026-11-02 r4-xchain-8): never a recipient either. */
const SWEEPER_WALLETS = new Set(["0xbbb074f17a54b7673b95cc04506d439d338bde8e", "0x62221d30b41072f614af963819ac9aaee29a5fd1"]);

const isEvm = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

/** True when this address's private key is public (a dev-tool default account or a tiny key). */
export function isPublicKeyWallet(address: string): boolean {
  return isEvm(address) && PREFIXES.has(address.slice(2, 18).toLowerCase());
}

/** Why this EVM address must never be a recipient, or null. No network. */
export function recipientBlockReason(address: string): string | null {
  if (!isEvm(address)) return null;
  const a = address.toLowerCase();
  if (BURN.has(a)) return "That is a zero / burn address: anything sent there is gone for good.";
  if (isPublicKeyWallet(a)) return "That is a public test wallet (its private key is published, e.g. Hardhat/Anvil account #0): bots sweep anything sent to it within seconds.";
  if (SWEEPER_DELEGATES[a] || SWEEPER_WALLETS.has(a)) return "That address belongs to a known sweeper (it drains published-key wallets).";
  if (isCompromised(a)) return "That wallet was reported hacked: anything sent there can be taken.";
  return null;
}

/** The first blocked address in a list, as a form error ("Line 3: …"), or "". `label(i)` names the row. */
export function recipientsError(addresses: readonly string[], label: (i: number) => string = (i) => `Recipient ${i + 1}`): string {
  for (let i = 0; i < addresses.length; i++) {
    const r = recipientBlockReason(addresses[i]);
    if (r) return `${label(i)}: ${r}`;
  }
  return "";
}

/** Solana: the system program and the incinerator accept transfers no one can ever move again. */
const SOL_BURN = new Set(["11111111111111111111111111111111", "1nc1nerator11111111111111111111111111111111"]);
export function solRecipientBlockReason(address: string): string | null {
  return SOL_BURN.has(address.trim()) ? "That is a Solana burn / program address: anything sent there is gone for good." : null;
}

/** What an address's code says it is: a plain wallet, a 7702-delegated wallet (and to what), or a contract. */
export function classifyCode(code: string | undefined | null): { kind: "eoa" } | { kind: "delegated"; delegate: string } | { kind: "contract" } {
  const c = (code ?? "0x").toLowerCase();
  if (c === "0x" || c === "") return { kind: "eoa" };
  if (c.startsWith("0xef0100") && c.length === 2 + 46) return { kind: "delegated", delegate: `0x${c.slice(8)}` };
  return { kind: "contract" };
}

/** The reads `checkRecipients` needs: a viem PublicClient fits. */
export interface RecipientReader {
  getCode(args: { address: Hex }): Promise<Hex | undefined>;
  call(args: { to: Hex; data: Hex }): Promise<{ data?: Hex }>;
}
const SEL = { decimals: "0x313ce567", token0: "0x0dfe1681" } as const;
const answers = async (r: RecipientReader, to: string, data: Hex) => {
  try { const out = await r.call({ to: to as Hex, data }); return !!out.data && out.data.length >= 66; } catch { return false; }
};

/** Full verdict per address (sync blocks first, then on-chain code). A read that fails says "ok" rather than inventing a
 *  warning; the sync blocks never depend on the network. */
export async function checkRecipients(reader: RecipientReader, addresses: readonly string[], concurrency = 6): Promise<RecipientVerdict[]> {
  const list = [...new Set(addresses.filter(isEvm).map((a) => a.toLowerCase()))];
  const out = new Map<string, RecipientVerdict>();
  let next = 0;
  const one = async (a: string): Promise<RecipientVerdict> => {
    const blocked = recipientBlockReason(a);
    if (blocked) return { address: a, level: "block", reason: blocked };
    let code: Hex | undefined;
    try { code = await reader.getCode({ address: a as Hex }); } catch { return { address: a, level: "ok", reason: "" }; }
    const k = classifyCode(code);
    if (k.kind === "eoa") return { address: a, level: "ok", reason: "" };
    if (k.kind === "delegated") {
      if (SWEEPER_DELEGATES[k.delegate]) return { address: a, level: "block", reason: `This wallet hands its funds to ${SWEEPER_DELEGATES[k.delegate]} (EIP-7702 delegation to ${k.delegate}): anything sent is swept at once.` };
      if (KNOWN_DELEGATES[k.delegate]) return { address: a, level: "ok", reason: "" };
      return { address: a, level: "warn", reason: `This wallet runs unknown code (EIP-7702 delegation to ${k.delegate}). That is how sweeper-controlled wallets look: send only if you know who controls it.` };
    }
    if (await answers(reader, a, SEL.token0)) return { address: a, level: "warn", reason: "That is a liquidity pool contract, not a wallet: tokens sent to it are usually lost." };
    if (await answers(reader, a, SEL.decimals)) return { address: a, level: "warn", reason: "That is a token contract, not a wallet: tokens sent to it are usually lost." };
    return { address: a, level: "ok", reason: "" };
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, async () => {
    while (next < list.length) { const a = list[next++]; out.set(a, await one(a)); }
  }));
  return list.map((a) => out.get(a)!);
}
