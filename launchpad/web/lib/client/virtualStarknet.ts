"use client";
// The STARKPad Starknet account of an EVM or Solana wallet (lib/starknet/virtualAccount.ts derives it). This module:
//   - asks the connected EVM (wagmi) or Solana (Wallet Standard) wallet for the domain-bound signature ONCE (owner
//     2026-12-10: "only one address for each wallet ... a signature can bring it up"). The wallet's CURRENT account is
//     read right before signing and must be the connected one, so the text never names another address than the one
//     the wallet signs with. The address this browser remembers for the wallet must come out again, or nothing opens;
//     an account no open has reproduced yet asks for one confirming signature before its first deposit
//     (ensureVirtualConfirmed). Solana opens with its one text (no date: no Phantom alert); funds left in an account
//     from before 9 Dec 2026 are recovered once, out of the way (lib/client/virtualRecover.ts);
//   - keeps the Stark key in this module's memory, and an AES-GCM copy in THIS TAB's sessionStorage whose key is a
//     non-extractable WebCrypto key (IndexedDB): a reload stays unlocked, a closed tab is locked, and neither storage
//     alone opens anything;
//   - signs and sends in the tab (no popup): each transaction is dry-run first (fee estimate = simulation, a revert
//     refuses), the account deploys itself on its first transaction from its own STRK, and the next transaction's
//     fee and nonce are prepared ahead so a click only sends;
//   - without STRK for the fee (a new account that just received bridged USDC; owner 2026-12-08), pays it in a token
//     it holds through AVNU's paymaster (lib/starknet/paymaster.ts): the user is asked first, and what is signed is
//     built here (our calls + one capped fee transfer), never taken from the service.
// The key is never sent to any server and never logged. The only network peer is the site's Starknet RPC relay,
// which sees addresses and signed transactions, as with any wallet.
import type { Hex } from "viem";
import { adoptVirtualStarknet, currentStarknetConnection, disconnectStarknet, isVirtualConnection, setVirtualDisconnectHook } from "./starknetWallet";
import { getHub, subscribeHub } from "./wallets/hub";
import { SOURCE_SETTLE_MS, sourceGone } from "@/lib/starknet/autoAccount";
import { knownRecord, rememberAddress } from "./knownAccounts";
import type { LocalStarknetSigner, StarknetCall } from "./communityWallets";
import { withBase } from "@/lib/basePath";
import { waitStarknetTx } from "./starknetTx";
import { accountForKey, assertCurrentEvm, confirmVirtualSignature, currentSolanaAccount, defaultGen, exportText, isVirtualHost, unlockVirtualAccount, sigHex, virtualCtorCalldata, VIRTUAL_ACCOUNT_CLASS, type MessageGen, type SourceKind } from "@/lib/starknet/virtualAccount";
import { reviewCalls } from "@/lib/starknet/signPolicy";
import { starkpadSignPolicy } from "./virtualSignPolicy";
import { classifyPaymasterError, GAS_TOKENS, gasAmountText, PAYMASTER_URL, PAYMASTER_WINDOW_S, verifyPrepared, type GasToken, type PmDeployment } from "@/lib/starknet/paymaster";

const SN_MAIN = "0x534e5f4d41494e";
const SESSION_KEY = "starkpad:sn-account:v1";
const IDB = { db: "starkpad-sn-account", store: "k", id: "session" };
/** SNIP-12 messages the account signs without a popup: the site's own sign-ins and settings. Anything else, an
 *  OutsideExecution (SNIP-9) above all, could move funds and is refused. */
const TYPED_OK = new Set(["Membership", "Comment", "Referral", "TokenProfile", "ManageOrders", "Unlock"]);

export interface VirtualInfo {
  kind: SourceKind;
  source: string;
  address: string;
  deployed: boolean | null;
  /** the unlock text that opened it (lib/starknet/virtualAccount.ts MessageGen): always the wallet kind's one text */
  gen: MessageGen;
  /** two signatures made at different times gave this account (no confirm needed before a deposit) */
  confirmed: boolean;
}
let secret: string | null = null;
let info: VirtualInfo | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
export const subscribeVirtual = (f: () => void) => (subs.add(f), () => void subs.delete(f));
export const virtualInfo = (): VirtualInfo | null => info;

/** This page may offer the account (starkpad.fun, or local dev): every other host never asks for the signature. */
export const virtualAllowedHere = () => typeof window !== "undefined" && isVirtualHost(window.location.host);

// ── the source wallet's signature (ONE plain message signature; the wallet's current account, re-read first) ──
export type SourceSigner = { address: string; sign: (message: string) => Promise<Hex> };
type SolSignFeature = { signMessage: (...i: { account: unknown; message: Uint8Array }[]) => Promise<readonly { signature: Uint8Array }[]> };
type StdAccount = { address: string; chains?: readonly string[] };
type StdWallet = { name?: string; accounts?: readonly StdAccount[]; features: Record<string, unknown> };

async function evmSigner(): Promise<SourceSigner> {
  const [{ getAccount, signMessage }, { wagmiConfig }] = await Promise.all([import("wagmi/actions"), import("@/lib/wagmi")]);
  const address = getAccount(wagmiConfig).address;
  if (!address) throw new Error("Connect an EVM wallet first (MetaMask, Rabby, Coinbase Wallet...).");
  return {
    address,
    sign: (message) => {
      // the account the wallet signs with right now must still be the one the text names
      assertCurrentEvm(getAccount(wagmiConfig).address, address);
      return signMessage(wagmiConfig, { account: address, message }) as Promise<Hex>;
    },
  };
}

/** The wallet's accounts as it reports them NOW: a silent standard:connect (never a prompt), else its account list. */
async function currentAccounts(w: StdWallet): Promise<readonly StdAccount[]> {
  const feat = w.features["standard:connect"] as { connect?: (i?: { silent?: boolean }) => Promise<{ accounts?: readonly StdAccount[] }> } | undefined;
  if (feat?.connect) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const r = await Promise.race([feat.connect({ silent: true }), new Promise<null>((res) => { timer = setTimeout(() => res(null), 1500); })]);
      if (r && r.accounts?.length) return r.accounts;
    } catch { /* no answer: the list the wallet holds */ }
    finally { if (timer) clearTimeout(timer); }
  }
  return w.accounts ?? [];
}
/** A plain solana:signMessage of the exact text, by the account the wallet is on NOW, which must be `connected`.
 *  Otherwise nothing is signed and the page's connection is refreshed (the wallet sheet then shows the account the
 *  wallet is really on). */
function solanaSignerFor(w: StdWallet, connected: string): SourceSigner {
  const f = w.features["solana:signMessage"] as unknown as SolSignFeature | undefined;
  if (!f) throw new Error("This Solana wallet can't sign messages here. Try Phantom, Solflare or Backpack.");
  return {
    address: connected,
    sign: async (message) => {
      let account: StdAccount;
      try { account = currentSolanaAccount(await currentAccounts(w), connected); }
      catch (e) {
        void import("./wallets/adapters").then((m) => m.checkStillConnected()).catch(() => {});
        throw e;
      }
      return sigHex((await f.signMessage({ account, message: new TextEncoder().encode(message) }))[0].signature);
    },
  };
}
async function solanaSigner(): Promise<SourceSigner> {
  const conn = getHub().conns.solana;
  if (!conn) throw new Error("Connect a Solana wallet first (Phantom, Solflare, Backpack...).");
  const { getWallets } = await import("@wallet-standard/app");
  const w = getWallets().get().find((x) => x.name === conn.name && "solana:signMessage" in x.features);
  if (!w) throw new Error(`${conn.name} can't sign messages here. Reconnect it and try again.`);
  return solanaSignerFor(w as unknown as StdWallet, conn.address);
}
/** The page's connected wallet of this kind as a signer (also used by the one-time recovery). */
export const sourceSigner = (kind: SourceKind): Promise<SourceSigner> => (kind === "evm" ? evmSigner() : solanaSigner());

/** A Wallet Standard Solana wallet + account a panel connected itself → the signer the unlock needs. */
export function solanaStandardSigner(wallet: { features: Record<string, unknown> }, account: { address: string }): SourceSigner {
  return solanaSignerFor(wallet as StdWallet, account.address);
}

/** Which source wallets are connected right now (for the panel's buttons). */
export async function sourceWallets(): Promise<{ evm: string | null; solana: string | null }> {
  let evm: string | null = null;
  try {
    const [{ getAccount }, { wagmiConfig }] = await Promise.all([import("wagmi/actions"), import("@/lib/wagmi")]);
    evm = getAccount(wagmiConfig).address ?? null;
  } catch { /* no EVM */ }
  return { evm, solana: getHub().conns.solana?.address ?? null };
}

/** The signer of the open account's wallet (memory only, this tab): the confirm before a first deposit uses it. */
let openedWith: SourceSigner | null = null;

/** ONE signature → the wallet's one account, adopted as the page's Starknet wallet. A remembered address that doesn't
 *  come out again refuses (the funds stay there); a first open is remembered as not confirmed yet. */
export async function unlockVirtualStarknet(kind: SourceKind, o: { signer?: SourceSigner } = {}): Promise<VirtualInfo> {
  if (!virtualAllowedHere()) throw new Error("Your STARKPad account opens only on starkpad.fun.");
  // `signer`: a wallet a panel already holds (the cross-chain buy's own Solana connection); else the page's wallet
  const s = o.signer ?? (kind === "evm" ? await evmSigner() : await solanaSigner());
  const gen = defaultGen(kind);
  const rec = knownRecord(kind, s.address, gen);
  const v = await unlockVirtualAccount(kind, s.address, s.sign, gen, rec?.address ?? null);
  const confirmed = v.matched || !!rec?.confirmed;
  rememberAddress(kind, v.source, gen, v.address, confirmed);
  await open(v.kind, v.source, v.privateKey, gen, confirmed);
  openedWith = s;
  await saveSession().catch(() => { /* storage off: memory only, re-sign after a reload */ });
  return info!;
}

/**
 * Before the FIRST deposit into the open account (the Bridge's send, a copied address): unless two signatures made at
 * different times already gave this account, or it is on chain (deploying took this key), ask the wallet once more
 * and require the same account. A wallet whose signatures change is stopped here, before any funds arrive. No-op for
 * a confirmed account, and for any other Starknet wallet.
 */
export async function ensureVirtualConfirmed(): Promise<void> {
  const i = info;
  if (!i || i.confirmed) return;
  if (i.deployed === true || (await isDeployed().catch(() => false))) return markConfirmed(i);
  const s = openedWith && sameSource(i.kind, openedWith.address, i.source) ? openedWith : await sourceSigner(i.kind);
  if (!sameSource(i.kind, s.address, i.source)) throw new Error("Switch your wallet back to the one that opened this STARKPad account, then try again. Nothing was sent.");
  await confirmVirtualSignature(i.kind, i.source, s.sign, i.address, i.gen);
  markConfirmed(i);
}
function markConfirmed(i: VirtualInfo) {
  rememberAddress(i.kind, i.source, i.gen, i.address, true);
  if (info && info.address === i.address) { info = { ...info, confirmed: true }; emit(); }
}
const sameSource = (kind: SourceKind, a: string, b: string) => (kind === "evm" ? a.toLowerCase() === b.toLowerCase() : a === b);

/** This tab's encrypted copy → unlocked again (after a reload). False when there is none or it doesn't open. */
export async function restoreVirtualStarknet(): Promise<boolean> {
  if (secret) return true;
  if (!virtualAllowedHere()) return false;
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return false;
    const box = JSON.parse(raw) as { iv: string; ct: string; kind: SourceKind; source: string; address: string; gen?: number };
    // one account per wallet: a copy of a Solana account from before 9 Dec 2026 (the first text) isn't reopened
    const gen = defaultGen(box.kind);
    if (box.kind === "solana" && box.gen !== 2) { sessionStorage.removeItem(SESSION_KEY); return false; }
    const key = await idbKey(false);
    if (!key) return false;
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(box.iv) as BufferSource }, key, unb64(box.ct) as BufferSource);
    const pk = new TextDecoder().decode(plain);
    if (BigInt(accountForKey(pk).address) !== BigInt(box.address)) return false;
    const rec = knownRecord(box.kind, box.source, gen);
    await open(box.kind, box.source, pk, gen, !!rec?.confirmed && BigInt(rec.address) === BigInt(box.address));
    return true;
  } catch {
    return false;
  }
}

/** Forget it in this tab (memory + session copy) and disconnect it. Funds stay in the account: signing again reopens it. */
let locking = false;
export function lockVirtualStarknet(): void {
  if (locking) return; // (disconnectStarknet below calls back here through the hook)
  locking = true;
  try { lockNow(); } finally { locking = false; }
}
function lockNow(): void {
  stopSourceWatch();
  openedWith = null;
  secret = null;
  info = null;
  prepared = null;
  nonce = null;
  deployedKnown = false;
  gasAccepted.clear();
  try { sessionStorage.removeItem(SESSION_KEY); } catch { /* none */ }
  if (isVirtualConnection(currentStarknetConnection())) disconnectStarknet();
  emit();
}

/** Re-adopt the unlocked account as the page's Starknet wallet (after another wallet was connected meanwhile). */
export function reconnectVirtual(): boolean {
  if (!secret || !info) return false;
  adoptVirtualStarknet(signer(info.address));
  return true;
}

/** The export text, only after the user ticked the warning (the panel enforces it). */
export function exportVirtualKey(): string {
  if (!secret || !info) throw new Error("Unlock your STARKPad account first.");
  return exportText({ address: info.address, privateKey: secret, classHash: VIRTUAL_ACCOUNT_CLASS });
}

// Disconnecting the account from any button (wallet sheet, nav, the account panel) locks it.
setVirtualDisconnectHook(() => { if (secret || info) lockVirtualStarknet(); });

// ── the wallet that opened the account went away: lock it ───────────────────────────────────
let stopWatch: (() => void) | null = null;
function stopSourceWatch() { stopWatch?.(); stopWatch = null; }
function watchSource(kind: SourceKind, source: string) {
  stopSourceWatch();
  const settleAt = Date.now() + SOURCE_SETTLE_MS;
  const offs: (() => void)[] = [];
  let stopped = false; // (the EVM watcher is added after an import: never after this watch was stopped)
  let timer: ReturnType<typeof setTimeout> | null = null;
  const later = (f: () => void) => { if (!timer) timer = setTimeout(() => { timer = null; f(); }, Math.max(0, settleAt - Date.now()) + 50); };
  if (kind === "solana") {
    const check = () => {
      if (!info || info.source !== source) return;
      const h = getHub();
      const waiting = Date.now() < settleAt || h.restoring.includes("solana");
      if (sourceGone("solana", source, h.conns.solana?.address, waiting)) lockVirtualStarknet();
      else if (!h.conns.solana) later(check);
    };
    offs.push(subscribeHub(check));
    check();
  } else {
    void Promise.all([import("wagmi/actions"), import("@/lib/wagmi")]).then(([{ watchAccount, getAccount }, { wagmiConfig }]) => {
      if (stopped || !info || info.source !== source) return;
      const check = (a: { address?: string; status: string }) => {
        if (!info || info.source !== source) return;
        const waiting = Date.now() < settleAt || a.status === "reconnecting" || a.status === "connecting";
        if (sourceGone("evm", source, a.status === "connected" ? a.address : null, waiting)) lockVirtualStarknet();
        else if (a.status !== "connected") later(() => check(getAccount(wagmiConfig)));
      };
      offs.push(watchAccount(wagmiConfig, { onChange: check }));
      check(getAccount(wagmiConfig));
    }).catch(() => {});
  }
  stopWatch = () => { stopped = true; offs.forEach((f) => { try { f(); } catch { /* gone */ } }); if (timer) clearTimeout(timer); };
}

async function open(kind: SourceKind, source: string, pk: string, gen: MessageGen, confirmed: boolean) {
  const a = accountForKey(pk);
  secret = a.privateKey;
  info = { kind, source, address: a.address, deployed: null, gen, confirmed };
  deployedKnown = false;
  nonce = null;
  prepared = null;
  adoptVirtualStarknet(signer(a.address));
  watchSource(kind, source);
  emit();
  void isDeployed().then((d) => { if (info && info.address === a.address) { info = { ...info, deployed: d }; emit(); } }).catch(() => {});
}

// ── session copy (AES-GCM, non-extractable key in IndexedDB) ──────────────────────────────────
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
function idb<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(IDB.db, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(IDB.store);
    r.onerror = () => rej(r.error);
    r.onsuccess = () => {
      const tx = r.result.transaction(IDB.store, mode);
      const q = f(tx.objectStore(IDB.store));
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
      tx.oncomplete = () => r.result.close();
    };
  });
}
async function idbKey(create: boolean): Promise<CryptoKey | null> {
  const have = (await idb<CryptoKey | undefined>("readonly", (s) => s.get(IDB.id) as IDBRequest<CryptoKey | undefined>).catch(() => undefined)) ?? null;
  if (have || !create) return have;
  // extractable: false: page script can use it but never read its bytes
  const k = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await idb("readwrite", (s) => s.put(k, IDB.id));
  return k;
}
async function saveSession() {
  if (!secret || !info) return;
  const key = await idbKey(true);
  if (!key) return;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, new TextEncoder().encode(secret) as BufferSource));
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({ iv: b64(iv), ct: b64(ct), kind: info.kind, source: info.source, address: info.address, gen: info.gen }));
}

// ── signing in the tab ────────────────────────────────────────────────────────────────────────
type SnLib = typeof import("starknet");
let lib: Promise<{ s: SnLib; provider: InstanceType<SnLib["RpcProvider"]> }> | null = null;
function sdk() {
  return (lib ??= import("starknet").then((s) => ({
    s,
    // pre-confirmed reads: the deploy (or the last trade) counts the moment the sequencer has executed it
    provider: new s.RpcProvider({ nodeUrl: new URL(withBase("/api/starknet/rpc"), window.location.href).toString(), chainId: s.constants.StarknetChainId.SN_MAIN, blockIdentifier: s.BlockTag.PRE_CONFIRMED }),
  })));
}
async function account() {
  if (!secret || !info) throw new Error("Your STARKPad account is locked: open it again from the Starknet wallet button.");
  const { s, provider } = await sdk();
  // Cairo 1 declared up front (no class read through the relay)
  return { s, provider, acct: new s.Account({ provider, address: info.address, signer: secret, cairoVersion: "1" }) };
}
let deployedKnown = false;
async function isDeployed(): Promise<boolean> {
  if (deployedKnown) return true;
  const { provider } = await sdk();
  const d = await provider.getClassHashAt(info!.address).then(() => true, () => false);
  if (d) deployedKnown = true;
  return d;
}
const NO_STRK = "Not enough STRK in your STARKPad account for this trade and its network fee. Fund it first: nothing was sent.";
const isNoGas = (e: unknown) => (e as { noGas?: boolean } | null)?.noGas === true;
/** A refused dry run in plain words (nothing was sent). */
function refused(e: unknown): Error {
  const m = String((e as Error)?.message ?? e);
  if (/insufficient|exceed.*balance|balance.*(low|exceed)|u256_sub Overflow|Resources bounds .* exceed balance/i.test(m)) return Object.assign(new Error(NO_STRK), { noGas: true });
  const why = m.match(/(?:Failure reason|revert(?:ed)? reason|execution_error)[^A-Za-z0-9]*([^"\\]{1,90})/i)?.[1];
  return new Error(`This transaction would fail on chain${why ? `: ${why.trim()}` : ""}. Nothing was sent.`);
}
const toJs = (calls: StarknetCall[]) => calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata }));
const callsKey = (calls: StarknetCall[]) => JSON.stringify(calls.map((c) => [BigInt(c.contract_address).toString(16), c.entry_point, c.calldata.map((x) => BigInt(x).toString(16))]));

/** Prepared ahead (prepareVirtual): the exact calls' dry-run fee at a known nonce, reused by a click within 12 s. */
let prepared: { key: string; nonce: bigint; bounds: unknown; at: number } | null = null;
let nonce: bigint | null = null;
const PREP_TTL_MS = 12_000;
async function nextNonce(): Promise<bigint> {
  if (nonce !== null) return nonce;
  const { provider } = await sdk();
  nonce = BigInt(await provider.getNonceForAddress(info!.address));
  return nonce;
}
let sending: Promise<unknown> = Promise.resolve();
/** The user's own other Starknet addresses derived in this tab (bundle wallets): transfers to them pass the guard. */
const linkedRecipients = new Set<string>();
/** Referrers of this tab's bundle funding: they pass only under the fee rule (at most 2% of what the call list spends). */
const feeLikeRecipients = new Set<string>();
export function trustVirtualRecipients(addresses: readonly string[], o: { feeOnly?: boolean } = {}): void {
  for (const a of addresses) { try { (o.feeOnly ? feeLikeRecipients : linkedRecipients).add("0x" + BigInt(a).toString(16)); } catch { /* not a felt */ } }
}

/** Dry-run these calls now so the click only signs and sends (deployed accounts; the first trade deploys first). */
export async function prepareVirtual(calls: StarknetCall[]): Promise<void> {
  if (!secret || !info || !calls.length || !(await isDeployed())) return;
  const key = callsKey(calls);
  if (prepared && prepared.key === key && Date.now() - prepared.at < PREP_TTL_MS) return;
  const { acct } = await account();
  const n = await nextNonce();
  const est = await acct.estimateInvokeFee(toJs(calls), { nonce: n, tip: 0n });
  prepared = { key, nonce: n, bounds: est.resourceBounds, at: Date.now() };
}

async function deployIfNeeded(): Promise<void> {
  if (await isDeployed()) return;
  const { acct } = await account();
  const pub = accountForKey(secret!).publicKey;
  let hash: string;
  try {
    hash = (await acct.deployAccount({ classHash: VIRTUAL_ACCOUNT_CLASS, constructorCalldata: virtualCtorCalldata(pub), addressSalt: pub, contractAddress: info!.address }, { tip: 0n })).transaction_hash;
  } catch (e) { throw refused(e); }
  const r = await waitStarknetTx(hash, 120_000);
  if (r.state !== "succeeded") throw new Error(`Creating your Starknet account ${r.state === "reverted" ? `failed${r.reason ? `: ${r.reason}` : ""}` : "is still pending"}. Nothing else was sent.`);
  deployedKnown = true;
  nonce = 1n;
  if (info) { info = { ...info, deployed: true }; emit(); }
}

// ── network fee in another token (no STRK in the account) ─────────────────────────────────────
const UNCERTAIN = "The network dropped the answer and this trade may already be on its way: check your activity before trying again.";
const NO_FEE_TOKEN = "Not enough STRK in your STARKPad account for the network fee, and nothing left over in USDC, ETH or USDT to pay it with. Spend a little less, or add STRK first: nothing was sent.";
/** After a fee-service send whose answer was lost: no new one until the lost signature can no longer be used. */
let pmUncertainUntil = 0;
/** Fee tokens the user agreed to pay in, this tab. */
const gasAccepted = new Set<string>();
const fhex = (x: unknown) => "0x" + BigInt(x as string).toString(16);

/**
 * The same calls, sent through AVNU's paymaster with the network fee paid in a token the account holds (or receives
 * from these very calls); a new account is created in the same transaction. Reached ONLY after the normal path refused
 * for lack of STRK (`noGas`, nothing sent). Each fee token is tried in turn; the user confirms a token once per tab;
 * what is signed is rebuilt and checked by lib/starknet/paymaster.ts. A failure before the send throws "nothing was
 * sent"; an answer lost after it throws UNCERTAIN and blocks another send until that signature has expired.
 */
async function viaPaymaster(calls: StarknetCall[], noGas: Error): Promise<string> {
  if (Date.now() < pmUncertainUntil) throw new Error(UNCERTAIN);
  const { s, acct } = await account();
  const address = info!.address;
  const pub = accountForKey(secret!).publicKey;
  const deployment: PmDeployment | null = (await isDeployed()) ? null : { address, class_hash: VIRTUAL_ACCOUNT_CLASS, salt: pub, calldata: virtualCtorCalldata(pub).map(fhex), version: 1 };
  const pm = new s.PaymasterRpc({ nodeUrl: PAYMASTER_URL });
  const invoke = { userAddress: address, calls: toJs(calls) };
  const wontLand = (why: string) => new Error(`This transaction would fail on chain${why ? `: ${why}` : ""}. Nothing was sent.`);
  const nowSec = () => Math.floor(Date.now() / 1000);
  for (const g of GAS_TOKENS as GasToken[]) {
    // (a second round only for a fee that moved, or an answer the user took long to confirm)
    for (let round = 0; round < 2; round++) {
      const parameters = { version: "0x1" as const, feeMode: { mode: "default" as const, gasToken: g.address }, timeBounds: { executeAfter: nowSec() - 60, executeBefore: nowSec() + PAYMASTER_WINDOW_S } };
      let prep;
      try {
        prep = await pm.buildTransaction(deployment ? { type: "deploy_and_invoke", deployment, invoke } : { type: "invoke", invoke }, parameters);
      } catch (e) {
        const f = classifyPaymasterError(e, calls.length);
        if (f.kind === "fee") break; // none of this token left after the calls: try the next one
        if (f.kind === "calls") throw wontLand(f.reason);
        throw noGas; // the service can't help right now: the plain, accurate message
      }
      let v;
      try { v = verifyPrepared(prep, { account: address, calls, gas: g, nowSec: nowSec(), deployment }); }
      catch (e) { if ((e as { overCap?: boolean })?.overCap) break; throw e; }
      if (!gasAccepted.has(g.symbol)) {
        const { confirmGasPayment } = await import("@/components/starknet/VirtualSignConfirm");
        if (!(await confirmGasPayment(g.symbol, gasAmountText(v.feeRaw, g)))) throw new Error("Cancelled: nothing was sent.");
        gasAccepted.add(g.symbol);
        if (v.before - nowSec() < 45) continue; // the answer aged while the sheet was open: ask the service again
      }
      const sig = await acct.signMessage(v.typedData as never);
      const signature = Array.isArray(sig) ? sig.map(fhex) : [fhex((sig as { r: bigint }).r), fhex((sig as { s: bigint }).s)];
      const signed = { userAddress: address, typedData: prep.type === "deploy" ? (v.typedData as never) : prep.typed_data, signature };
      try {
        const r = await pm.executeTransaction(deployment ? { type: "deploy_and_invoke", deployment, invoke: signed } : { type: "invoke", invoke: signed }, prep.parameters);
        nonce = null; // (an account created by the service starts at nonce 0: read it again)
        prepared = null;
        return r.transaction_hash;
      } catch (e) {
        const f = classifyPaymasterError(e, calls.length);
        if (f.kind === "fee") break; // the full fee isn't there in this token: the next one
        if (f.kind === "price") continue; // the fee rose past what was signed: a fresh quote, once
        if (f.kind === "calls") throw wontLand(f.reason);
        pmUncertainUntil = v.before * 1000;
        throw new Error(UNCERTAIN);
      }
    }
  }
  throw new Error(NO_FEE_TOKEN);
}

async function execute(calls: StarknetCall[], chainId: string = SN_MAIN): Promise<string> {
  if (BigInt(chainId) !== BigInt(SN_MAIN)) throw new Error("Your STARKPad account trades on Starknet Mainnet only.");
  if (!calls.length) throw new Error("Nothing to send.");
  // The signing guard (audit 2026-12-07 H1): no popup here, so a call list outside the known shapes (lib/starknet/
  // signPolicy.ts) is shown in a confirm sheet and sent only if the user accepts. Never auto-signed.
  if (!info) throw new Error("Your STARKPad account is locked: open it again from the Starknet wallet button.");
  const review = reviewCalls(calls, starkpadSignPolicy(info.address, [...linkedRecipients], [...feeLikeRecipients]));
  if (!review.auto) {
    const { confirmVirtualCalls } = await import("@/components/starknet/VirtualSignConfirm");
    if (!(await confirmVirtualCalls(review.reviews))) throw new Error("Signature cancelled: nothing was sent.");
  }
  // one at a time: nonces stay in order even when two panels send together
  const run = sending.then(async () => {
    // No STRK to create the account with: the fee service creates it and runs the calls in one transaction.
    try { await deployIfNeeded(); }
    catch (e) { if (isNoGas(e)) return viaPaymaster(calls, e as Error); throw e; }
    const { acct } = await account();
    const key = callsKey(calls);
    const n = await nextNonce();
    let bounds = prepared && prepared.key === key && prepared.nonce === n && Date.now() - prepared.at < PREP_TTL_MS ? prepared.bounds : null;
    prepared = null;
    if (!bounds) {
      try { bounds = (await acct.estimateInvokeFee(toJs(calls), { nonce: n, tip: 0n })).resourceBounds; }
      catch (e) { const r = refused(e); if (isNoGas(r)) return viaPaymaster(calls, r); throw r; }
    }
    // A dropped connection retries ONCE with the SAME nonce: at most one of the two can ever land, so a retry can't
    // spend twice. A nonce that already moved means the first one got through: never resent.
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await acct.execute(toJs(calls), { nonce: n, tip: 0n, resourceBounds: bounds as never });
        nonce = n + 1n;
        return r.transaction_hash;
      } catch (e) {
        nonce = null; // re-read on the next send
        const msg = String((e as Error)?.message ?? e);
        const transient = /fetch|network|timed? ?out|ECONN|socket|\b(429|50[0-9])\b|rate.?limit/i.test(msg);
        // after a send whose answer was lost, a retry's failure (duplicate hash, nonce used, or another dropped answer)
        // never means "nothing was sent": the first one may be landing (audit 2026-12-07 A2)
        if (attempt) throw new Error("The network dropped the answer and this trade may already be on its way: check your activity before trying again.");
        // (refused outright for lack of STRK = never accepted, so nothing was sent: the fee service may pay instead)
        if (!transient) { const r = refused(e); if (isNoGas(r)) return viaPaymaster(calls, r); throw r; }
        const { provider } = await sdk();
        const now = await provider.getNonceForAddress(info!.address).then(BigInt, () => null);
        if (now === null || now > n) throw new Error("The network dropped the answer and this trade may already be on its way: check your activity before trying again.");
      }
    }
  });
  sending = run.catch(() => {});
  return run;
}

async function signTypedData(typed: unknown): Promise<string[]> {
  const t = typed as { primaryType?: string };
  if (!t || !TYPED_OK.has(String(t.primaryType))) throw new Error("Your STARKPad account signs only this site's own sign-in and settings messages.");
  const { acct } = await account();
  const sig = await acct.signMessage(typed as never);
  return Array.isArray(sig) ? sig.map((x) => "0x" + BigInt(x as string).toString(16)) : ["0x" + (sig as { r: bigint }).r.toString(16), "0x" + (sig as { s: bigint }).s.toString(16)];
}

function signer(address: string): LocalStarknetSigner {
  // Bound to ITS account: a signer object still held by a run in flight (a bridge's last step, minutes later) never
  // signs with whatever account was opened since.
  const mine = () => { if (!info || BigInt(info.address) !== BigInt(address)) throw new Error("Your STARKPad account is locked: open it again from the Starknet wallet button."); };
  return { address, execute: async (calls, chainId) => { mine(); return execute(calls, chainId); }, signTypedData: async (typed) => { mine(); return signTypedData(typed); } };
}
