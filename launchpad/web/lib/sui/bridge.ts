// SUI <-> EVM MULTI-WALLET BRIDGE: the pure half (shared by the server route, the browser and the
// node tests). Relay has no Sui chain, so these routes go through LI.FI (measured 2026-10-27: every
// Sui route LI.FI offers is Mayan MCTP, ~20 min, both directions).
//
//   - the asset allowlist (Sui: SUI + native USDC; EVM: the majors LI.FI actually routes to/from Sui;
//     Arc, BNB Chain and Linea answered "No available quotes" in both directions, so they are absent);
//   - key and address parsing for Sui (suiprivkey1... bech32, or a 0x / base64 32-byte Ed25519 seed);
//   - the CHECKS a route must pass before anything is signed: an EVM deposit must go to the LI.FI
//     diamond with exactly the quoted value and name the Sui recipient; a Sui transaction must be
//     sent and gas-paid by the pair's own wallet, name the EVM recipient, never transfer the gas
//     coin away, and (from the simulation) spend no more of the source coin than the amount (+gas)
//     and none of any other coin.
import { Transaction } from "@mysten/sui/transactions";
import { decodeSuiPrivateKey, type Keypair } from "@mysten/sui/cryptography";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Secp256k1Keypair } from "@mysten/sui/keypairs/secp256k1";
import { Secp256r1Keypair } from "@mysten/sui/keypairs/secp256r1";
import { fromBase64, normalizeStructTag, normalizeSuiAddress, toHex } from "@mysten/sui/utils";
import { RELAY_ORIGINS, type RelayOrigin } from "../relayBuy";

/** LI.FI's chain id for Sui mainnet (above 2^53 - kept as text, never as a JS number). */
export const LIFI_SUI = "9270000000000000";
export const SUI_GRAPHQL_MAINNET = "https://graphql.mainnet.sui.io/graphql";
export const SUI_RPC_MAINNET = "https://fullnode.mainnet.sui.io:443";
export const SUI_TYPE = "0x2::sui::SUI";
export const SUI_USDC_TYPE = "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";
/** "Max" keeps this much SUI back for the bridge transaction's own gas. */
export const SUI_KEEP_BACK = 20_000_000n; // 0.02 SUI
/** A Sui bridge tx may budget at most this much gas (measured: 0.0016 SUI for a SUI->USDC->CCTP PTB). */
export const SUI_MAX_GAS_BUDGET = 500_000_000n; // 0.5 SUI

export type SuiAsset = { side: "sui"; key: string; chain: "Sui"; symbol: string; coinType: string; decimals: number };
export type EvmAsset = RelayOrigin & { side: "evm"; key: string };
export type BridgeAsset = SuiAsset | EvmAsset;

export const SUI_ASSETS: readonly SuiAsset[] = [
  { side: "sui", key: "sui:SUI", chain: "Sui", symbol: "SUI", coinType: SUI_TYPE, decimals: 9 },
  { side: "sui", key: "sui:USDC", chain: "Sui", symbol: "USDC", coinType: SUI_USDC_TYPE, decimals: 6 },
];
/** EVM chains with a live LI.FI route to AND from Sui (2026-10-27). */
export const SUI_EVM_CHAINS = [1, 8453, 42161, 10, 137, 43114] as const;
export const EVM_ASSETS: readonly EvmAsset[] = RELAY_ORIGINS
  .filter((o) => o.vm === "evm" && (SUI_EVM_CHAINS as readonly number[]).includes(o.chainId))
  .map((o) => ({ ...o, side: "evm" as const, key: `${o.chainId}:${o.currency.toLowerCase()}` }));
export const findAsset = (key: string): BridgeAsset | undefined => SUI_ASSETS.find((a) => a.key === key) ?? EVM_ASSETS.find((a) => a.key === key);
/** The LI.FI (chain, token) of an asset. */
export const lifiChainOf = (a: BridgeAsset) => (a.side === "sui" ? LIFI_SUI : String(a.chainId));
export const lifiTokenOf = (a: BridgeAsset) => (a.side === "sui" ? a.coinType : a.currency);
export const assetLabel = (a: BridgeAsset) => `${a.symbol} · ${a.chain}`;

/** LI.FI's diamond (the contract every EVM route calls and the approval spender LI.FI names).
 *  0x1231… on every chain allowed above (measured: Ethereum/Base/Arbitrum/OP/Polygon/Avalanche). */
export const LIFI_DIAMONDS = new Set(["0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae"]);

// ── addresses + keys ─────────────────────────────────────────────────────────────────────
export const isSuiAddr = (a: string) => /^0x[0-9a-fA-F]{64}$/.test(a);
export const isEvmAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
export const sameSui = (a: string, b: string) => { try { return normalizeSuiAddress(a) === normalizeSuiAddress(b); } catch { return false; } };

/** A Sui keypair from a pasted secret: `suiprivkey1…` (any scheme), or a 32-byte Ed25519 seed as 0x-hex / base64. */
export function suiKeypairOf(secret: string): Keypair {
  const s = secret.trim();
  if (s.startsWith("suiprivkey")) {
    const { scheme, secretKey } = decodeSuiPrivateKey(s);
    if (scheme === "ED25519") return Ed25519Keypair.fromSecretKey(secretKey);
    if (scheme === "Secp256k1") return Secp256k1Keypair.fromSecretKey(secretKey);
    if (scheme === "Secp256r1") return Secp256r1Keypair.fromSecretKey(secretKey);
    throw new Error(`unsupported key scheme ${scheme}`);
  }
  let bytes: Uint8Array | null = null;
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(s)) bytes = Uint8Array.from(s.replace(/^0x/, "").match(/../g)!.map((h) => parseInt(h, 16)));
  else if (/^[A-Za-z0-9+/]{43}=?$|^[A-Za-z0-9+/]{44}$/.test(s)) {
    const b = fromBase64(s);
    // `sui keytool` base64 form: 1 flag byte (0 = Ed25519) + 32 bytes
    bytes = b.length === 33 && b[0] === 0 ? b.slice(1) : b;
  }
  if (!bytes || bytes.length !== 32) throw new Error("not a Sui private key (suiprivkey1… or a 32-byte key)");
  return Ed25519Keypair.fromSecretKey(bytes);
}

export type SuiKeyWallet = { vm: "sui"; address: string; secret: string; amount?: string };
/** Pasted Sui keys, one per line ("key" or "key,amount"). Bad lines are reported, never guessed.
 *  A 0x + 64-hex key looks exactly like a Sui address; it is read as a key (the UI shows the derived
 *  address) - a pasted address only yields an unrelated EMPTY wallet whose quote then fails. */
export function parseSuiKeys(text: string): { wallets: SuiKeyWallet[]; errors: string[] } {
  const wallets: SuiKeyWallet[] = [];
  const errors: string[] = [];
  for (const [n, line] of text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).entries()) {
    const m = line.match(/^(\S+?)(?:[\s,;]+([\d.]+))?$/);
    const raw = m?.[1] ?? line;
    try {
      const kp = suiKeypairOf(raw);
      wallets.push({ vm: "sui", address: kp.toSuiAddress(), secret: raw, amount: m?.[2] });
    } catch (e) { errors.push(`line ${n + 1}: ${(e as Error).message}`); }
  }
  return { wallets, errors };
}

/** Destination lines for either side ("address" or "address,amount"). */
export function parseBridgeDests(text: string, side: "sui" | "evm"): { dests: { address: string; amount?: string }[]; errors: string[] } {
  const dests: { address: string; amount?: string }[] = [];
  const errors: string[] = [];
  for (const [n, line] of text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).entries()) {
    const [a, amt] = line.split(/[\s,;]+/);
    const ok = side === "sui" ? isSuiAddr(a) : isEvmAddr(a);
    if (!ok) { errors.push(`line ${n + 1}: not a ${side === "sui" ? "full Sui (0x + 64 hex)" : "0x"} address`); continue; }
    dests.push({ address: side === "sui" ? normalizeSuiAddress(a) : a, amount: amt });
  }
  return { dests, errors };
}

// ── the checks ───────────────────────────────────────────────────────────────────────────
export type CheckResult = { ok: true } | { ok: false; reason: string };
const fail = (reason: string): CheckResult => ({ ok: false, reason });

/** An EVM-source LI.FI transaction: the diamond, the chain, the exact value, the Sui recipient in the calldata. */
export function checkEvmLifiTx(p: {
  tx: { to: string; data: string; value: string; chainId: number; from?: string };
  approvalAddress?: string; chainId: number; native: boolean; amount: bigint; from: string; suiRecipient: string;
}): CheckResult {
  if (!LIFI_DIAMONDS.has(String(p.tx.to).toLowerCase())) return fail("route calls a contract that is not the LI.FI diamond");
  if (Number(p.tx.chainId) !== p.chainId) return fail("route is for another chain");
  if (p.tx.from && p.tx.from.toLowerCase() !== p.from.toLowerCase()) return fail("route was built for another sender");
  let value: bigint;
  try { value = BigInt(p.tx.value || "0"); } catch { return fail("route value unreadable"); }
  if (value !== (p.native ? p.amount : 0n)) return fail("route value does not match the amount");
  if (!p.native && (!p.approvalAddress || !LIFI_DIAMONDS.has(p.approvalAddress.toLowerCase()))) return fail("route asks to approve a spender that is not the LI.FI diamond");
  if (!/^0x[0-9a-fA-F]*$/.test(p.tx.data)) return fail("route calldata unreadable");
  if (!p.tx.data.toLowerCase().includes(normalizeSuiAddress(p.suiRecipient).slice(2))) return fail("route does not name the Sui recipient");
  return { ok: true };
}

/** A Sui-source transaction, statically: the sender + gas owner, the gas budget, the gas coin never
 *  handed away, and the EVM recipient present in its inputs. Returns the gas budget for the spend check. */
export function checkSuiTxStatic(b64: string, p: { from: string; evmRecipient: string }): CheckResult & { gasBudget?: bigint } {
  let d;
  try { d = Transaction.from(b64).getData(); } catch { return fail("route transaction unreadable"); }
  if (!d.sender || !sameSui(d.sender, p.from)) return fail("route transaction is for another sender");
  if (d.gasData.owner && !sameSui(d.gasData.owner, p.from)) return fail("route transaction has another gas payer");
  const budget = d.gasData.budget == null ? null : BigInt(d.gasData.budget);
  if (budget === null || budget > SUI_MAX_GAS_BUDGET) return fail("route gas budget missing or too large");
  for (const c of d.commands) {
    if (c.$kind === "TransferObjects" && c.TransferObjects.objects.some((o) => o.$kind === "GasCoin")) return fail("route transfers the whole gas coin");
  }
  const want = p.evmRecipient.toLowerCase().replace(/^0x/, "");
  const named = d.inputs.some((i) => {
    if (i.$kind !== "Pure") return false;
    const bytes = fromBase64(i.Pure.bytes);
    const ascii = Array.from(bytes, (x) => String.fromCharCode(x)).join("").toLowerCase();
    return ascii.includes(want) || toHex(bytes).toLowerCase().includes(want);
  });
  if (!named) return fail("route does not name the EVM recipient");
  return { ok: true, gasBudget: budget };
}

/** A Sui-source transaction's SIMULATED balance changes for the sender: at most `amount` of the
 *  source coin (plus the gas budget when that coin is SUI), at most the gas budget of SUI otherwise,
 *  and no other coin may leave the wallet. */
export function checkSuiSpend(changes: { coinType: string; address: string; amount: string }[], p: { from: string; coinType: string; amount: bigint; gasBudget: bigint }): CheckResult {
  const src = normalizeStructTag(p.coinType);
  const sui = normalizeStructTag(SUI_TYPE);
  for (const c of changes) {
    if (!sameSui(c.address, p.from)) continue;
    let delta: bigint;
    try { delta = BigInt(c.amount); } catch { return fail("simulation balance change unreadable"); }
    if (delta >= 0n) continue;
    const out = -delta;
    let type: string;
    try { type = normalizeStructTag(c.coinType); } catch { return fail("simulation coin type unreadable"); }
    if (type === src) {
      if (out > p.amount + (src === sui ? p.gasBudget : 0n)) return fail(`route spends ${out} > ${p.amount} of the source coin`);
    } else if (type === sui) {
      if (out > p.gasBudget) return fail("route spends SUI beyond its gas");
    } else return fail(`route spends another coin (${c.coinType})`);
  }
  return { ok: true };
}

/** A Sui tx digest (base58, 32 bytes) or an EVM tx hash. */
export const isTxHash = (h: string) => /^0x[0-9a-fA-F]{64}$/.test(h) || /^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(h);
