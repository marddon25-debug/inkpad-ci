"use client";
// MULTI-WALLET BRIDGE: one -> many, many -> one, many -> many, between any two chains the universal bridge routes
// (Arc, the EVM majors, Solana - USDC or the native coin). Every pair gets its own CHECKED Relay quote (the same server
// checks as the single bridge: Relay's own contracts, the exact amount, the recipient), all quoted in one request.
// Sources:
//   - the connected wallet (it signs each deposit in its own popup, one after another), or
//   - wallet keys the user pastes (EVM hex or Solana base58 / JSON) or the bundle wallets - held in THIS TAB'S MEMORY
//     only, never stored or sent anywhere. Each key signs its own deposit locally; all of them broadcast at the same
//     moment, so a many -> one or many -> many run lands together.
// Relay fills each transfer on the destination to the named address; the 1% platform bridge fee is inside the route.
import { createPublicClient, createWalletClient, defineChain, erc20Abi, getAddress, http, isAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { withBase } from "@/lib/basePath";
import { isFeeFree } from "@/lib/bulk/feeFree";
import { assetChainById } from "@/lib/assets";
import { NATIVE_EVM, RELAY_SOLANA, SOL_NATIVE, type RelayOrigin } from "@/lib/relayBuy";
import { signOrigin, type RelayQuote, feeWalletSession } from "@/lib/client/relay";

export type Mode = "one2many" | "many2one" | "many2many";
export type KeyWallet = { vm: "evm" | "svm"; address: string; secret: string };
export type Pair = { from: string; to: string; amount: bigint; key: KeyWallet | null };
export type PairState = { phase: "idle" | "quoting" | "signing" | "sent" | "filling" | "done" | "failed"; note?: string; quote?: RelayQuote; tx?: string; outTx?: string };

const ARC_RPC = typeof window !== "undefined" ? `${window.location.origin}${withBase("/api/arc/rpc")}` : "https://rpc.blockdaemon.mainnet.arc.io";

// ── keys (tab memory only) ────────────────────────────────────────────────────────────────
const B58 = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
/** Parse pasted keys, one per line ("key" or "key,amount"). Wrong-network keys are reported, never guessed. */
export async function parseKeys(text: string, vm: "evm" | "svm"): Promise<{ wallets: (KeyWallet & { amount?: string })[]; errors: string[] }> {
  const wallets: (KeyWallet & { amount?: string })[] = [];
  const errors: string[] = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const [n, line] of lines.entries()) {
    const m = line.match(/^(\[[\d,\s]+\]|\S+?)(?:[\s,;]+([\d.]+))?$/);
    const raw = m?.[1] ?? line;
    const amount = m?.[2];
    try {
      if (vm === "evm") {
        const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
        if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Error("not an EVM private key");
        wallets.push({ vm, address: privateKeyToAccount(hex as Hex).address, secret: hex, amount });
      } else {
        const { getBase58Encoder, createKeyPairFromBytes, getAddressFromPublicKey } = await import("@solana/kit");
        let bytes: Uint8Array;
        if (raw.startsWith("[")) bytes = Uint8Array.from(JSON.parse(raw) as number[]);
        else if (B58.test(raw)) bytes = Uint8Array.from(getBase58Encoder().encode(raw));
        else throw new Error("not a Solana secret key");
        if (bytes.length !== 64) throw new Error("a Solana secret key is 64 bytes");
        const kp = await createKeyPairFromBytes(bytes);
        const address = await getAddressFromPublicKey(kp.publicKey);
        wallets.push({ vm, address, secret: raw, amount });
      }
    } catch (e) { errors.push(`line ${n + 1}: ${(e as Error).message}`); }
  }
  return { wallets, errors };
}

/** Destination addresses, one per line ("address" or "address,amount"), checked against the destination network. */
export function parseDests(text: string, vm: "evm" | "svm"): { dests: { address: string; amount?: string }[]; errors: string[] } {
  const dests: { address: string; amount?: string }[] = [];
  const errors: string[] = [];
  for (const [n, line] of text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).entries()) {
    const [a, amt] = line.split(/[\s,;]+/);
    const ok = vm === "evm" ? isAddress(a) : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
    if (!ok) { errors.push(`line ${n + 1}: not a ${vm === "evm" ? "0x" : "Solana"} address`); continue; }
    dests.push({ address: vm === "evm" ? getAddress(a) : a, amount: amt });
  }
  return { dests, errors };
}

// ── planning ─────────────────────────────────────────────────────────────────────────────
export const toRaw = (s: string | undefined, decimals: number): bigint => {
  const v = (s ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(v)) return 0n;
  const [i, f = ""] = v.split(".");
  return BigInt(i) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
};

/** The transfers a mode makes. `each`: the default amount per transfer (a row's own amount wins). */
export function planPairs(mode: Mode, p: {
  sources: (KeyWallet & { amount?: string })[]; connected: string | null; dests: { address: string; amount?: string }[]; each: string; decimals: number;
}): { pairs: Pair[]; error?: string } {
  const amt = (row?: string) => toRaw(row || p.each, p.decimals);
  if (mode === "one2many") {
    const src = p.sources[0] ?? null;
    const from = src?.address ?? p.connected;
    if (!from) return { pairs: [], error: "Connect the sending wallet (or paste its key)." };
    if (!p.dests.length) return { pairs: [], error: "Add the destination addresses." };
    return { pairs: p.dests.map((d) => ({ from, to: d.address, amount: amt(d.amount), key: src })) };
  }
  if (!p.sources.length) return { pairs: [], error: "Paste the sending wallets' keys (or load the bundle wallets)." };
  if (mode === "many2one") {
    const to = p.dests[0]?.address;
    if (!to) return { pairs: [], error: "Add the one destination address." };
    return { pairs: p.sources.map((s) => ({ from: s.address, to, amount: amt(s.amount), key: s })) };
  }
  if (p.dests.length !== p.sources.length) return { pairs: [], error: `Many -> many pairs wallet #k with address #k: ${p.sources.length} senders but ${p.dests.length} addresses.` };
  return { pairs: p.sources.map((s, i) => ({ from: s.address, to: p.dests[i].address, amount: amt(p.dests[i].amount ?? s.amount), key: s })) };
}

// ── quotes, signing, delivery ───────────────────────────────────────────────────────────
async function relay<T>(body: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Promise<T> {
  const r = await fetch(withBase("/api/relay"), { method: "POST", headers: { "content-type": "application/json", ...extraHeaders }, body: JSON.stringify(body), cache: "no-store" });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok || (j as { error?: string }).error) throw new Error((j as { error?: string }).error ?? `HTTP ${r.status}`);
  return j;
}

export async function quoteAll(pairs: Pair[], origin: RelayOrigin, dest: RelayOrigin): Promise<({ quote: RelayQuote } | { error: string })[]> {
  const out: ({ quote: RelayQuote } | { error: string })[] = [];
  for (let s = 0; s < pairs.length; s += 100) {
    const chunk = pairs.slice(s, s + 100);
    const r = await relay<{ results: ({ quote: RelayQuote } | { error: string })[] }>({
      op: "transfers",
      items: chunk.map((p) => ({ origin: { chainId: origin.chainId, currency: origin.currency }, dest: { chainId: dest.chainId, currency: dest.currency }, user: p.from, recipient: p.to, amount: p.amount.toString() })),
    }, feeWalletSession(chunk.find((p) => isFeeFree(p.from))?.from)); // the fee wallet's rows go free (lib/bridge/feeWaiver.ts)
    out.push(...r.results);
  }
  return out;
}

function evmChain(chainId: number) {
  const c = assetChainById(chainId);
  const rpc = chainId === 5042 ? ARC_RPC : c?.rpc;
  if (!rpc) throw new Error(`no RPC for chain ${chainId}`);
  return defineChain({ id: chainId, name: c?.name ?? String(chainId), nativeCurrency: { name: c?.coin ?? "ETH", symbol: c?.coin ?? "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
}

/** A key wallet signs its own checked deposit (EVM: the approval if short, then the deposit; Solana: the one tx). */
async function signWithKey(q: RelayQuote, key: KeyWallet): Promise<string> {
  if (Date.now() - q.quotedAt > 60_000) throw new Error("quote expired - send again");
  const s = q.steps;
  if (s.kind === "svm") {
    if (key.vm !== "svm") throw new Error("this route needs a Solana key");
    const k = await import("@solana/kit");
    const bytes = key.secret.startsWith("[") ? Uint8Array.from(JSON.parse(key.secret) as number[]) : Uint8Array.from(k.getBase58Encoder().encode(key.secret));
    const kp = await k.createKeyPairFromBytes(bytes);
    const tx = k.getTransactionDecoder().decode(Uint8Array.from(atob(s.tx), (c) => c.charCodeAt(0)));
    const signed = await k.signTransaction([kp], tx);
    const r = await relay<{ signature: string }>({ op: "sol-send", tx: k.getBase64EncodedWireTransaction(signed) });
    return r.signature;
  }
  if (key.vm !== "evm") throw new Error("this route needs an EVM key");
  if (s.chainId !== q.origin.chainId) throw new Error("route chain mismatch");
  const native = q.origin.currency === NATIVE_EVM;
  const total = s.txs.reduce((a, t) => a + BigInt(t.value), 0n);
  if (total !== (native ? BigInt(q.in.amount) : 0n)) throw new Error("route value mismatch");
  const account = privateKeyToAccount(key.secret as Hex);
  if (account.address.toLowerCase() !== key.address.toLowerCase()) throw new Error("key mismatch");
  const chain = evmChain(s.chainId);
  const pub = createPublicClient({ chain, transport: http() });
  const wallet = createWalletClient({ account, chain, transport: http() });
  if (s.approval) {
    if (BigInt(s.approval.amount) > BigInt(q.in.amount)) throw new Error("approval larger than the quote");
    const have = await pub.readContract({ address: s.approval.token as Address, abi: erc20Abi, functionName: "allowance", args: [account.address, s.approval.spender as Address] });
    if (have < BigInt(s.approval.amount)) {
      const h = await wallet.writeContract({ address: s.approval.token as Address, abi: erc20Abi, functionName: "approve", args: [s.approval.spender as Address, BigInt(s.approval.amount)] });
      const rc = await pub.waitForTransactionReceipt({ hash: h, pollingInterval: 500 });
      if (rc.status !== "success") throw new Error("approval reverted");
    }
  }
  let last = "";
  for (const t of s.txs) {
    last = await wallet.sendTransaction({ to: t.to as Address, data: t.data as Hex, value: BigInt(t.value) });
  }
  return last;
}

/** Sign + send every quoted pair: key wallets all at once, the connected wallet one popup after another. */
export async function sendAll(pairs: Pair[], quotes: ({ quote: RelayQuote } | { error: string })[], onRow: (i: number, s: PairState) => void, connected: string | null): Promise<void> {
  const keyed: number[] = [];
  const viaWallet: number[] = [];
  pairs.forEach((p, i) => {
    const q = quotes[i];
    if (!q || "error" in q) { onRow(i, { phase: "failed", note: q && "error" in q ? q.error : "no quote" }); return; }
    (p.key ? keyed : viaWallet).push(i);
  });
  const fire = async (i: number) => {
    const q = (quotes[i] as { quote: RelayQuote }).quote;
    onRow(i, { phase: "signing", quote: q });
    try {
      const tx = pairs[i].key ? await signWithKey(q, pairs[i].key!) : await signOrigin(q, undefined, connected ?? undefined);
      onRow(i, { phase: "sent", quote: q, tx });
    } catch (e) {
      onRow(i, { phase: "failed", quote: q, note: (e as { shortMessage?: string }).shortMessage ?? (e as Error).message?.slice(0, 120) });
    }
  };
  // every key wallet in the same instant (one wallet's own steps stay in order inside signWithKey)
  const keyedRun = Promise.all(keyed.map((i) => fire(i)));
  for (const i of viaWallet) await fire(i); // a wallet popup at a time
  await keyedRun;
}

/** Follow every sent transfer to delivery (one status request for all of them, every 3 s, up to 6 minutes). */
export async function trackAll(ids: { i: number; requestId: string }[], onRow: (i: number, s: Partial<PairState>) => void): Promise<void> {
  let open = ids.slice();
  const t0 = Date.now();
  while (open.length && Date.now() - t0 < 360_000) {
    await new Promise((r) => setTimeout(r, 3_000));
    let res: { status: string; outTx?: string }[] = [];
    try { res = (await relay<{ results: { status: string; outTx?: string }[] }>({ op: "statuses", requestIds: open.map((x) => x.requestId) })).results; } catch { continue; }
    const still: typeof open = [];
    open.forEach((x, k) => {
      const st = res[k]?.status ?? "unknown";
      if (st === "success") onRow(x.i, { phase: "done", outTx: res[k].outTx });
      else if (st === "failure" || st === "refund") onRow(x.i, { phase: "failed", note: st === "refund" ? "refunded to the sender" : "Relay could not fill it" });
      else { onRow(x.i, { phase: "filling" }); still.push(x); }
    });
    open = still;
  }
}

export const isSolana = (o: RelayOrigin) => o.chainId === RELAY_SOLANA;
/** What "Max" leaves behind for the deposit's own fee: SOL on Solana, USDC on Arc (its gas coin), ETH-likes on EVM. */
export const keepBack = (o: RelayOrigin) =>
  o.currency === SOL_NATIVE ? 5_000_000n /* 0.005 SOL */ : o.chainId === 5042 ? 50_000_000_000_000_000n /* 0.05 USDC (18 dp) */ : o.currency === NATIVE_EVM ? 2_000_000_000_000_000n /* 0.002 */ : 0n;

/** Each sender's balance of the origin token (raw), for "Max". */
export async function balancesOf(addresses: string[], origin: RelayOrigin): Promise<bigint[]> {
  const out: bigint[] = new Array(addresses.length).fill(0n);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, addresses.length) }, async () => {
    while (next < addresses.length) {
      const i = next++;
      try {
        const sol = isSolana(origin);
        const r = await fetch(withBase("/api/bridge"), { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
          body: JSON.stringify({ action: "balances", ...(sol ? { solOwner: addresses[i] } : { owner: addresses[i] }), chains: [origin.chainId] }) });
        const d = await r.json();
        const rows = (d?.balances ?? d)?.[origin.chainId] as { currency: string; raw: string }[] | null;
        const row = rows?.find((x) => x.currency.toLowerCase() === origin.currency.toLowerCase());
        out[i] = row ? BigInt(row.raw) : 0n;
      } catch { /* 0: shown as unknown balance */ }
    }
  }));
  return out;
}
