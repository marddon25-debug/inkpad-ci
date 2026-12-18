"use client";
// The browser side of Circle's CCTP for third-party tokens (lib/cctpx.ts): ONE flow for the Uni stocks, $UNIPAD and every
// UniPad-launched token. Reads (is it registered, where is it wrapped, what does it cost), the two setup steps (register
// on Arc once, pay Circle to deploy the wrapper per chain) and the two moves (Arc -> chain, chain -> Arc), all FORWARDED:
// Circle delivers on the destination, so the receiver needs no gas there. Every send goes from the connected wallet;
// nothing here holds a key.
import { encodeFunctionData, formatEther, getAddress, type Address, type Hex, type PublicClient } from "viem";
import { getPublicClient, sendTransaction, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { chunk, sendWalletCalls } from "@/lib/client/walletBatch";
import { withBase } from "@/lib/basePath";
import {
  ARC_DOMAIN, CCTS, CCTS_ABI, CCTPX_DESTINATIONS, DEPLOY_FEE_HEADROOM_BPS, ERC20_MIN_ABI, REGISTER_BATCH, deployRemoteCall, registerCall, transferCall,
  type Call, type CctpxDestination,
} from "@/lib/cctpx";

export const ARC_CHAIN_ID = 5042;
/** A paid wrapper deploy is delivered by Circle minutes later; until it shows, the same deploy isn't offered again. */
const HOLD_MS = 30 * 60_000;
const holdKey = (token: string, domain: number) => `unipad:cctpx-deploy:${token.toLowerCase()}:${domain}`;
export const deployHeld = (token: string, domain: number) => { try { return Date.now() - Number(localStorage.getItem(holdKey(token, domain)) ?? 0) < HOLD_MS; } catch { return false; } };
const hold = (token: string, domain: number) => { try { localStorage.setItem(holdKey(token, domain), String(Date.now())); } catch { /* private mode: the chain read still guards */ } };

export const client = (chainId: number) => getPublicClient(wagmiConfig, { chainId }) as unknown as PublicClient | undefined;

/** The service REVERTS for an unknown id, so only a revert reads as "no"; a network failure is unknown (null), which
 *  holds a paid deploy (a second one is paid again). */
export async function resolveToken(c: PublicClient, id: Hex): Promise<Address | null | false> {
  try {
    const a = await c.readContract({ address: CCTS, abi: CCTS_ABI, functionName: "resolveTokenAddress", args: [id] });
    return /^0x0{40}$/i.test(a) ? false : getAddress(a);
  } catch (e) {
    return /revert|TokenNotRegistered|0x5d0028cf/i.test(String((e as Error)?.message)) ? false : null;
  }
}

export interface CctpxStatus {
  token: Address;
  id: Hex | null;
  /** true / false / null (unreadable) */
  registered: boolean | null;
  /** the wrapper address per destination domain: address, false (none) or null (unreadable) */
  wrapped: Record<number, Address | false | null>;
}

export async function cctpxStatus(token: Address, domains: readonly number[] = CCTPX_DESTINATIONS.map((d) => d.domain)): Promise<CctpxStatus> {
  const arc = client(ARC_CHAIN_ID)!;
  const t = getAddress(token);
  const id = (await arc.readContract({ address: CCTS, abi: CCTS_ABI, functionName: "getOwnerlessTokenId", args: [t] }).catch(() => null)) as Hex | null;
  const home = id ? await resolveToken(arc, id) : null;
  const registered = home === null ? null : !!home;
  const wrapped: Record<number, Address | false | null> = {};
  await Promise.all(domains.map(async (dom) => {
    const d = CCTPX_DESTINATIONS.find((x) => x.domain === dom);
    const c = d ? client(d.chainId) : undefined;
    wrapped[dom] = !id || registered === false ? false : registered && c ? await resolveToken(c, id) : null;
  }));
  return { token: t, id, registered, wrapped };
}

async function quote(body: Record<string, unknown>): Promise<{ signedQuote: Hex; fee: bigint }> {
  const r = await fetch(withBase("/api/cctpx/quote"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(j?.error ?? "Circle did not quote this.");
  return { signedQuote: j.signedQuote as Hex, fee: BigInt(j.feeTotalAmount) };
}
/** Circle's fee to deploy `id`'s wrapper on `dst`, paid in Arc USDC (native, 18 dp). */
export const deployQuote = (id: Hex, dst: number) => quote({ kind: "deploy", tokenId: id, src: ARC_DOMAIN, dst });
/** Circle's fee for a forwarded transfer (paid in the source chain's coin). */
export const transferQuote = (id: Hex, src: number, dst: number, amount: bigint, to: Address) => quote({ kind: "transfer", tokenId: id, src, dst, amount: amount.toString(), forwardTo: to });

/** Send calls on `chainId` from the connected wallet, in batches where the wallet batches. */
async function sendOn(chainId: number, calls: Call[], onStep?: (s: string) => void, onLanded?: (i: number) => void) {
  await switchChain(wagmiConfig, { chainId });
  let n = 0;
  for (const b of chunk(calls, REGISTER_BATCH)) {
    const base = n;
    await sendWalletCalls({
      chainId, calls: b,
      sendOne: async (call) => {
        const h = await sendTransaction(wagmiConfig, { chainId, to: call.to, data: call.data, ...(call.value ? { value: call.value } : {}) });
        const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h, timeout: 240_000 });
        if (rc.status !== "success") throw new Error(`reverted on chain: ${h}`);
      },
      onProgress: (done) => onStep?.(`${base + done}/${calls.length} sent`),
      onLanded: (idx) => idx.forEach((i) => onLanded?.(base + i)),
    });
    n += b.length;
  }
}

/** Register (if needed) every token on Arc, then pay Circle to deploy each one's wrapper on each chosen chain that lacks
 *  it. `reviewed`: the per-token fee the payer was shown for each domain; a live fee more than 30% above it stops the run
 *  before anything more is sent. Resumable: each step is re-read from the chain. */
export async function registerAndWrap(p: { tokens: Address[]; domains: number[]; payer: Address; reviewed: Record<number, bigint>; onStep?: (s: string) => void }): Promise<{ registered: number; deploys: number }> {
  const arc = client(ARC_CHAIN_ID)!;
  const st = await Promise.all(p.tokens.map((t) => cctpxStatus(t, p.domains)));
  if (st.some((s) => s.registered === null)) throw new Error("Couldn't read Circle's registry right now: nothing was sent. Try again in a moment.");
  const toRegister = st.filter((s) => s.registered === false);
  if (toRegister.length) {
    p.onStep?.(`Registering ${toRegister.length} with Circle on Arc…`);
    await sendOn(ARC_CHAIN_ID, toRegister.map((s) => registerCall(s.token)), p.onStep);
  }
  const calls: Call[] = [];
  const which: { token: Address; domain: number }[] = [];
  for (const s of st) {
    const id = s.id!;
    for (const dom of p.domains) {
      if (s.wrapped[dom] || deployHeld(s.token, dom)) continue;
      if (s.wrapped[dom] === null && s.registered) throw new Error(`Couldn't read whether ${destName(dom)} already has the wrapper: nothing more was sent (a second deploy is paid again).`);
      const reviewed = p.reviewed[dom];
      if (!reviewed) throw new Error(`No reviewed fee for ${destName(dom)}: refresh and try again.`);
      const q = await deployQuote(id, dom);
      const cap = (reviewed * (10_000n + DEPLOY_FEE_HEADROOM_BPS)) / 10_000n;
      if (q.fee > cap) throw new Error(`Circle's fee for ${destName(dom)} moved to ${formatEther(q.fee)} USDC, over the ${formatEther(reviewed)} shown + 30%: nothing more was sent. Refresh and try again.`);
      calls.push(deployRemoteCall(s.token, dom, q.signedQuote, q.fee, p.payer));
      which.push({ token: s.token, domain: dom });
    }
  }
  if (calls.length) {
    const total = calls.reduce((a, c) => a + c.value, 0n);
    const have = await arc.getBalance({ address: p.payer });
    if (have < total + 5n * 10n ** 16n) throw new Error(`Needs ${Number(formatEther(total)).toFixed(3)} USDC for Circle's fees plus gas; the wallet has ${Number(formatEther(have)).toFixed(3)}.`);
    p.onStep?.(`Paying Circle for ${calls.length} wrapper${calls.length === 1 ? "" : "s"}…`);
    await sendOn(ARC_CHAIN_ID, calls, p.onStep, (i) => hold(which[i].token, which[i].domain));
  }
  return { registered: toRegister.length, deploys: calls.length };
}

const destName = (dom: number) => CCTPX_DESTINATIONS.find((d) => d.domain === dom)?.name ?? `domain ${dom}`;

/** Move `amount` of `token` from Arc to `dest`, delivered to `to` by Circle. Approves the Arc TokenManager when short. */
export async function moveFromArc(p: { token: Address; amount: bigint; dest: CctpxDestination; from: Address; to: Address; onStep?: (s: string) => void }): Promise<Hex> {
  const arc = client(ARC_CHAIN_ID)!;
  const s = await cctpxStatus(p.token, [p.dest.domain]);
  if (!s.id || !s.registered || !s.wrapped[p.dest.domain]) throw new Error(`This token isn't on ${p.dest.name} yet.`);
  const mgr = (await arc.readContract({ address: CCTS, abi: CCTS_ABI, functionName: "resolveTokenManager", args: [s.id] })) as Address;
  const calls: Call[] = [];
  const allow = await arc.readContract({ address: s.token, abi: ERC20_MIN_ABI, functionName: "allowance", args: [p.from, mgr] });
  if (allow < p.amount) calls.push({ to: s.token, value: 0n, data: approveData(mgr, p.amount) });
  p.onStep?.("Quoting Circle's fee…");
  const q = await transferQuote(s.id, ARC_DOMAIN, p.dest.domain, p.amount, p.to);
  calls.push(transferCall({ tokenId: s.id, amount: p.amount, destinationDomain: p.dest.domain, recipient: p.to, signedQuote: q.signedQuote, fee: q.fee, refundTo: p.from }));
  p.onStep?.("Confirm in your wallet…");
  return sendLast(ARC_CHAIN_ID, calls);
}

/** Bring `amount` of the wrapper on `src` back to Arc, delivered to `to` (the fee is paid in that chain's coin). */
export async function moveToArc(p: { token: Address; amount: bigint; src: CctpxDestination; from: Address; to: Address; onStep?: (s: string) => void }): Promise<Hex> {
  const c = client(p.src.chainId);
  if (!c) throw new Error(`${p.src.name} isn't reachable from this site.`);
  const s = await cctpxStatus(p.token, [p.src.domain]);
  const wrapper = s.wrapped[p.src.domain];
  if (!s.id || !wrapper) throw new Error(`This token isn't on ${p.src.name}.`);
  const mgr = (await c.readContract({ address: CCTS, abi: CCTS_ABI, functionName: "resolveTokenManager", args: [s.id] })) as Address;
  const calls: Call[] = [];
  const allow = await c.readContract({ address: wrapper, abi: ERC20_MIN_ABI, functionName: "allowance", args: [p.from, mgr] });
  if (allow < p.amount) calls.push({ to: wrapper, value: 0n, data: approveData(mgr, p.amount) });
  p.onStep?.("Quoting Circle's fee…");
  const q = await transferQuote(s.id, p.src.domain, ARC_DOMAIN, p.amount, p.to);
  const have = await c.getBalance({ address: p.from });
  if (have < q.fee) throw new Error(`Needs ${formatEther(q.fee)} of ${p.src.name}'s coin for Circle's fee; the wallet has ${formatEther(have)}.`);
  calls.push(transferCall({ tokenId: s.id, amount: p.amount, destinationDomain: ARC_DOMAIN, recipient: p.to, signedQuote: q.signedQuote, fee: q.fee, refundTo: p.from }));
  p.onStep?.("Confirm in your wallet…");
  return sendLast(p.src.chainId, calls);
}

/** Wrapper balances of `who` on each domain where `token` is wrapped. */
export async function wrappedBalances(token: Address, who: Address, s?: CctpxStatus): Promise<Record<number, bigint | null>> {
  const st = s ?? (await cctpxStatus(token));
  const out: Record<number, bigint | null> = {};
  await Promise.all(Object.entries(st.wrapped).map(async ([dom, w]) => {
    if (!w) return;
    const d = CCTPX_DESTINATIONS.find((x) => x.domain === Number(dom));
    const c = d ? client(d.chainId) : undefined;
    out[Number(dom)] = c ? await c.readContract({ address: w, abi: ERC20_MIN_ABI, functionName: "balanceOf", args: [who] }).catch(() => null) : null;
  }));
  return out;
}

const approveData = (spender: Address, amount: bigint) => encodeFunctionData({ abi: ERC20_MIN_ABI, functionName: "approve", args: [spender, amount] });

/** Send in order; returns the LAST call's hash (the transfer). */
async function sendLast(chainId: number, calls: Call[]): Promise<Hex> {
  await switchChain(wagmiConfig, { chainId });
  let last: Hex = "0x";
  for (const call of calls) {
    last = await sendTransaction(wagmiConfig, { chainId, to: call.to, data: call.data, ...(call.value ? { value: call.value } : {}) });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash: last, timeout: 240_000 });
    if (rc.status !== "success") throw new Error(`reverted on chain: ${last}`);
  }
  return last;
}
