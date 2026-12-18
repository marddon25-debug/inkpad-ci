"use client";
// LINKED STARKNET WALLETS (flag NEXT_PUBLIC_STARKNET_LINKED_WALLET, off by default).
//
// EVM: the moment an EVM wallet connects (and no Starknet wallet is connected), its linked Starknet account
// (lib/starknet/linkedAccount.ts: Ready v0.4 with an Eip191 owner = the EVM address) becomes THE page's Starknet wallet.
// Its address is pure math, so it shows instantly, before any signature or deployment, and every route into Starknet
// (bridge, Pay with, buys from other chains) lands there because they all read the connected Starknet wallet. Every
// transaction is signed by the EVM wallet itself (personal_sign, one popup); STARKPad holds no key and stores nothing.
//
// Solana: no audited Solana-signature account exists on Starknet (docs/STARKNET_LINKED_WALLET.md), so a Solana wallet
// opens the signature-derived STARKPad account (lib/client/virtualStarknet.ts). Its Starknet ADDRESS (public, never the
// key) is remembered per Solana address so the wallet menu can show it on the next visit before any signature.
import type { Hex } from "viem";
import type { LocalStarknetSigner, StarknetCall } from "./communityWallets";
import { adoptVirtualStarknet, currentStarknetConnection, disconnectStarknet, rememberedStarknetWalletId } from "./starknetWallet";
import { withBase } from "@/lib/basePath";
import { waitStarknetTx } from "./starknetTx";
import { LinkedEvmSigner, formatEip191Signature, hashBytes, linkedAddressForEvm, linkedDeployPayload, normalizeEvm, shortSource, withValidateMargin } from "@/lib/starknet/linkedAccount";
import { reviewCalls } from "@/lib/starknet/signPolicy";
import { starkpadSignPolicy } from "./virtualSignPolicy";
import { linkedEnabledHere } from "@/lib/starknet/linkedFlag";
import { knownAddress } from "./knownAccounts";

const SN_MAIN = "0x534e5f4d41494e";
export const LINKED_ID_PREFIX = "linked:evm:";
const SOL_KEY = "starkpad:sn-linked:sol:v1";
/** Same allowlist as the STARKPad account: the site's own sign-ins and settings only (never a SNIP-9 OutsideExecution). */
const TYPED_OK = new Set(["Membership", "Comment", "Referral", "TokenProfile", "ManageOrders", "Unlock"]);

export const isLinkedConnection = (id: string | undefined) => !!id && id.startsWith(LINKED_ID_PREFIX);

/** The linked Starknet address of an EVM address (no network, no signature). */
export const linkedStarknetOf = (evm: string): string => linkedAddressForEvm(evm);

// ── Solana: the remembered public address of the derived account ─────────────────────────────
export function rememberSolanaLinked(sol: string, starknet: string): void {
  try {
    const m = JSON.parse(localStorage.getItem(SOL_KEY) || "{}") as Record<string, string>;
    m[sol] = starknet;
    localStorage.setItem(SOL_KEY, JSON.stringify(m));
  } catch { /* private mode */ }
}
export function solanaLinked(sol: string): string | null {
  try { return (JSON.parse(localStorage.getItem(SOL_KEY) || "{}") as Record<string, string>)[sol] ?? null; } catch { return null; }
}

// ── EVM: adopt / drop ─────────────────────────────────────────────────────────────────────────
/** The user disconnected the linked account on purpose this page: don't adopt it again until the EVM wallet changes. */
let dismissedFor: string | null = null;

/** Smart-contract wallets can't own a linked account (their signatures aren't the address's own ECDSA key), and funds
 *  sent to such an address could never be moved. So the account is offered only when ALL of this holds, checked with
 *  no popup, failing closed:
 *    - the wallet is a browser-extension (injected) wallet, not WalletConnect / Safe / a smart-wallet SDK;
 *    - the address has no contract code on Ethereum mainnet and on the wallet's current chain (an EIP-7702 delegation,
 *      code 0xef0100…, is fine: the address still signs with its own key).
 *  The first route that sends funds additionally asks for one free proof signature (ensureLinkedProven). */
export async function linkedEligible(evm: string): Promise<boolean> {
  try {
    const a = normalizeEvm(evm);
    const [{ getAccount, getBytecode }, { wagmiConfig }] = await Promise.all([import("wagmi/actions"), import("@/lib/wagmi")]);
    const acct = getAccount(wagmiConfig);
    if (acct.address?.toLowerCase() !== a || acct.connector?.type !== "injected") return false;
    const known = new Set<number>(wagmiConfig.chains.map((c) => c.id));
    const chains = [...new Set([1, acct.chainId].filter((c): c is number => typeof c === "number" && known.has(c)))];
    if (!chains.includes(1)) return false;
    for (const chainId of chains) {
      const code = await getBytecode(wagmiConfig, { address: a, chainId: chainId as never });
      if (code && code !== "0x" && !code.toLowerCase().startsWith("0xef0100")) return false;
    }
    return true;
  } catch {
    return false; // unknown = not offered
  }
}

/** Make `evm`'s linked account the page's Starknet wallet, unless a real Starknet wallet (or the STARKPad account) is
 *  connected or remembered, the user dismissed it, or the wallet isn't eligible. Returns the linked address. */
export async function adoptLinkedEvm(evm: string): Promise<string | null> {
  const a = normalizeEvm(evm);
  if (dismissedFor === a) return null;
  // One address per wallet (owner 2026-12-10): never where the STARKPad account is offered, and never for an EVM wallet
  // that already has a STARKPad account in this browser (lib/starknet/linkedFlag.ts).
  if (!linkedEnabledHere() || knownAddress("evm", a, 1)) return null;
  const blocked = () => {
    const cur = currentStarknetConnection();
    // a returning user's own Starknet wallet (reconnecting right now, or later) always wins
    return (cur && !isLinkedConnection(cur.wallet.id)) || (!cur && !!rememberedStarknetWalletId());
  };
  if (blocked()) return null;
  const cur = currentStarknetConnection();
  if (cur && cur.wallet.id === LINKED_ID_PREFIX + a) return cur.address;
  if (!(await linkedEligible(a))) return null;
  if (blocked() || dismissedFor === a) return null; // (re-checked after the await)
  const address = linkedAddressForEvm(a);
  adoptVirtualStarknet(signerFor(a, address), `Linked to ${shortSource(a)}`, LINKED_ID_PREFIX + a);
  return address;
}

// ── proof: this wallet really signs for its linked account ───────────────────────────────────
const PROOF_KEY = "starkpad:sn-linked:proved:v1";
/** A fixed 32-byte value that is not a transaction: "STARKPad linked wallet proof v1" as a felt. Signing it moves nothing. */
const PROOF_FELT = BigInt("0x" + Array.from(new TextEncoder().encode("STARKPad linked wallet proof v1"), (b) => b.toString(16).padStart(2, "0")).join(""));
const proved = (evm: string): boolean => { try { return (JSON.parse(localStorage.getItem(PROOF_KEY) || "[]") as string[]).includes(evm); } catch { return false; } };
const markProved = (evm: string) => { try { const l = JSON.parse(localStorage.getItem(PROOF_KEY) || "[]") as string[]; if (!l.includes(evm)) localStorage.setItem(PROOF_KEY, JSON.stringify([...l, evm].slice(-50))); } catch { /* private mode: asked again next time */ } };

/** Before funds are sent to a linked account: one free signature proving the EVM wallet can sign for it (asked once
 *  per address, remembered as a public fact). Throws, and nothing is sent, when the wallet can't. No-op for any other
 *  Starknet wallet. */
export async function ensureLinkedProven(): Promise<void> {
  const cur = currentStarknetConnection();
  if (!cur || !isLinkedConnection(cur.wallet.id)) return;
  const evm = cur.wallet.id.slice(LINKED_ID_PREFIX.length) as Hex;
  if (proved(evm)) return;
  let sig: Hex;
  try { sig = await personalSign(evm, hashBytes(PROOF_FELT)); }
  catch (e) { throw refused(e); }
  try { await formatEip191Signature(evm, PROOF_FELT, sig); }
  catch (e) { throw new Error(`This wallet can't sign for a linked Starknet account (${String((e as Error)?.message ?? e)}) Nothing was sent. Use Ready or Braavos instead.`); }
  markProved(evm);
}

/** True when the connected Starknet wallet is `evm`'s linked account. */
export function isLinkedFor(evm: string): boolean {
  const cur = currentStarknetConnection();
  try { return !!cur && cur.wallet.id === LINKED_ID_PREFIX + normalizeEvm(evm); } catch { return false; }
}

/** The EVM wallet went away or changed: drop its linked account (a real Starknet wallet is never touched). */
export function dropLinkedEvm(): void {
  const cur = currentStarknetConnection();
  if (cur && isLinkedConnection(cur.wallet.id)) disconnectStarknet();
}

/** The linked account was disconnected from the wallet menu while its EVM wallet stayed: keep it off this page. */
export function markLinkedDismissed(evm: string): void {
  try { dismissedFor = normalizeEvm(evm); } catch { /* not an address */ }
}

/** The user pressed disconnect on the linked row. */
export function dismissLinkedEvm(): void {
  const cur = currentStarknetConnection();
  if (cur && isLinkedConnection(cur.wallet.id)) dismissedFor = cur.wallet.id.slice(LINKED_ID_PREFIX.length);
  dropLinkedEvm();
}

// ── signing through the EVM wallet ────────────────────────────────────────────────────────────
type SnLib = typeof import("starknet");
let lib: Promise<{ s: SnLib; provider: InstanceType<SnLib["RpcProvider"]> }> | null = null;
function sdk() {
  return (lib ??= import("starknet").then((s) => ({
    s,
    provider: new s.RpcProvider({ nodeUrl: new URL(withBase("/api/starknet/rpc"), window.location.href).toString(), chainId: s.constants.StarknetChainId.SN_MAIN, blockIdentifier: s.BlockTag.PRE_CONFIRMED }),
  })));
}

/** personal_sign of 32 raw bytes by the connected EVM wallet; refuses when the wallet switched to another address. */
async function personalSign(evm: Hex, bytes: Uint8Array): Promise<Hex> {
  const [{ getAccount, signMessage }, { wagmiConfig }] = await Promise.all([import("wagmi/actions"), import("@/lib/wagmi")]);
  const now = getAccount(wagmiConfig).address?.toLowerCase();
  if (now !== evm) throw new Error(`Switch your EVM wallet back to ${shortSource(evm)}: this Starknet account belongs to it.`);
  return signMessage(wagmiConfig, { account: evm, message: { raw: bytes } }) as Promise<Hex>;
}

function refused(e: unknown): Error {
  const m = String((e as Error)?.message ?? e);
  if (/user (rejected|denied)|rejected the request|cancel/i.test(m)) return new Error("Signature cancelled: nothing was sent.");
  if (/insufficient|exceed.*balance|balance.*(low|exceed)|u256_sub Overflow|Resources bounds .* exceed balance/i.test(m)) return new Error("Not enough STRK in your linked Starknet account for this and its network fee. Fund it first: nothing was sent.");
  const why = m.match(/(?:Failure reason|revert(?:ed)? reason|execution_error)[^A-Za-z0-9]*([^"\\]{1,90})/i)?.[1];
  return new Error(`This transaction would fail on chain${why ? `: ${why.trim()}` : ""}. Nothing was sent.`);
}
const toJs = (calls: StarknetCall[]) => calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata }));

function signerFor(evm: Hex, address: string): LocalStarknetSigner {
  let sending: Promise<unknown> = Promise.resolve();
  let deployed = false;
  const account = async () => {
    const { s, provider } = await sdk();
    return { s, provider, acct: new s.Account({ provider, address, signer: new LinkedEvmSigner(evm, (b) => personalSign(evm, b)), cairoVersion: "1" }) };
  };
  const isDeployed = async () => {
    if (deployed) return true;
    const { provider } = await sdk();
    deployed = await provider.getClassHashAt(address).then(() => true, () => false);
    return deployed;
  };
  const deployIfNeeded = async () => {
    if (await isDeployed()) return;
    const { acct } = await account();
    const payload = linkedDeployPayload(evm);
    let hash: string;
    try {
      // estimate without a signature (SKIP_VALIDATE), then add the on-chain EIP-191 check back: ONE wallet popup
      const est = await acct.estimateAccountDeployFee(payload, { tip: 0n });
      hash = (await acct.deployAccount(payload, { tip: 0n, resourceBounds: withValidateMargin(est.resourceBounds as never) })).transaction_hash;
    } catch (e) { throw refused(e); }
    const r = await waitStarknetTx(hash, 120_000);
    if (r.state !== "succeeded") throw new Error(`Creating your linked Starknet account ${r.state === "reverted" ? `failed${r.reason ? `: ${r.reason}` : ""}` : "is still pending"}. Nothing else was sent.`);
    deployed = true;
    markProved(evm);
  };
  const execute = async (calls: StarknetCall[], chainId: string = SN_MAIN): Promise<string> => {
    if (BigInt(chainId) !== BigInt(SN_MAIN)) throw new Error("Your linked Starknet account trades on Starknet Mainnet only.");
    if (!calls.length) throw new Error("Nothing to send.");
    // The wallet shows only a 32-byte hash, so STARKPad's own review sheet explains any call list outside the known
    // shapes before the wallet is asked (same guard as the STARKPad account).
    const review = reviewCalls(calls, starkpadSignPolicy(address));
    if (!review.auto) {
      const { confirmVirtualCalls } = await import("@/components/starknet/VirtualSignConfirm");
      if (!(await confirmVirtualCalls(review.reviews))) throw new Error("Signature cancelled: nothing was sent.");
    }
    const run = sending.then(async () => {
      await deployIfNeeded();
      const { acct } = await account();
      let bounds;
      try { bounds = withValidateMargin((await acct.estimateInvokeFee(toJs(calls), { tip: 0n })).resourceBounds as never); }
      catch (e) { throw refused(e); }
      try { return (await acct.execute(toJs(calls), { tip: 0n, resourceBounds: bounds })).transaction_hash; }
      catch (e) { throw refused(e); }
    });
    sending = run.catch(() => {});
    return run;
  };
  const signTypedData = async (typed: unknown): Promise<string[]> => {
    const t = typed as { primaryType?: string };
    if (!t || !TYPED_OK.has(String(t.primaryType))) throw new Error("Your linked Starknet account signs only this site's own sign-in and settings messages.");
    const { acct } = await account();
    const sig = await acct.signMessage(typed as never);
    return (sig as string[]).map((x) => "0x" + BigInt(x).toString(16));
  };
  return { address, execute, signTypedData };
}
