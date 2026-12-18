"use client";
// "Funds from before 9 Dec: <amount> - Recover" (owner 2026-12-10). A Solana wallet that opened its STARKPad account
// with the first unlock text (before 2026-12-09) left funds in that account; the wallet has ONE account now. Recover:
//   1. the wallet's one account is open (one signature if it isn't), and confirmed before this first deposit into it;
//   2. ONE signature of the first text (the wallet warns once that this old request carries an old date: the panel
//      says so before it opens). Its key stays in this function's memory and is dropped at the end: the old account
//      is never adopted, never shown as an account, never saved;
//   3. everything it holds moves to the one account in ONE transaction, signed in the tab (then the page switches to
//      that account): the fee kept is the real
//      fee of those exact calls (a dry run, with the account's deploy first if it isn't on chain) x 1.5, at least
//      0.005 STRK (lib/starknet/moveAll.ts); without STRK for that, the fee is paid in a token it holds through the
//      fee service, keeping the quoted fee x 1.5 of that token. Every call is checked to be a plain transfer to the
//      one account before anything is signed.
// The key is never sent anywhere and never logged; the only peers are the site's Starknet RPC relay and the fee
// service (which sees only what any wallet's transaction shows).
import { STRK, USDC } from "@/lib/starknet/constants";
import { unlockVirtualAccount, virtualCtorCalldata, VIRTUAL_ACCOUNT_CLASS } from "@/lib/starknet/virtualAccount";
import { aboveDust, feeTokenKeep, moveAllCalls, moveEverything, onlyTransfersTo, type MoveCall, type MoveHolding, type MoveIo } from "@/lib/starknet/moveAll";
import { classifyPaymasterError, GAS_TOKENS, PAYMASTER_URL, PAYMASTER_WINDOW_S, verifyPrepared, type PmDeployment } from "@/lib/starknet/paymaster";
import { knownRecord, rememberAddress } from "./knownAccounts";
import { ensureVirtualConfirmed, reconnectVirtual, sourceSigner, unlockVirtualStarknet, virtualAllowedHere, virtualInfo } from "./virtualStarknet";
import { waitStarknetTx } from "./starknetTx";
import { withBase } from "@/lib/basePath";

export type RecoverStep = "main" | "old" | "moving";
export interface RecoverResult { from: string; to: string; hash: string | null; moved: MoveHolding[] }

const felt = (a: string) => "0x" + BigInt(a).toString(16);
const fhex = (x: unknown) => "0x" + BigInt(x as string).toString(16);
const toJs = (calls: MoveCall[]) => calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata }));
const NO_STRK = "Not enough STRK there for the network fee.";
const LOST = "The network dropped the answer and the move may already be on its way. Check your account in a minute before trying again.";

/** What an account holds (core tokens and launches), from the site's balance reader. */
export async function readHoldings(owner: string): Promise<MoveHolding[]> {
  const r = await fetch(withBase(`/api/starknet/balances?owner=${felt(owner)}`), { cache: "no-store" });
  const j = (await r.json().catch(() => null)) as { holdings?: MoveHolding[]; error?: string } | null;
  if (!r.ok || !j || !Array.isArray(j.holdings)) throw new Error("Couldn't read that account's balances right now. Try again in a moment: nothing was sent.");
  return j.holdings;
}

function refused(e: unknown): Error {
  const m = String((e as Error)?.message ?? e);
  if (/insufficient|exceed.*balance|balance.*(low|exceed)|u256_sub Overflow|Resources bounds .* exceed balance/i.test(m)) return Object.assign(new Error(NO_STRK), { noGas: true });
  const why = m.match(/(?:Failure reason|revert(?:ed)? reason|execution_error)[^A-Za-z0-9]*([^"\\]{1,90})/i)?.[1];
  return new Error(`The move would fail on chain${why ? `: ${why.trim()}` : ""}. Nothing was sent.`);
}

/**
 * The whole recovery. `onStep` says what the wallet is about to be asked for. Resolves with what moved (empty when
 * the old account holds nothing above dust: nothing was sent).
 */
export async function recoverEarlierFunds(o: { onStep?: (s: RecoverStep) => void } = {}): Promise<RecoverResult> {
  if (!virtualAllowedHere()) throw new Error("Your STARKPad account opens only on starkpad.fun.");
  // 1. the one account, open and confirmed (this is a deposit into it)
  let main = virtualInfo();
  const signer = await sourceSigner("solana");
  if (!main || main.kind !== "solana" || main.source !== signer.address) {
    o.onStep?.("main");
    main = await unlockVirtualStarknet("solana");
  }
  await ensureVirtualConfirmed();
  const to = main.address;

  // 2. the old account: one signature of the first text, key in memory only
  o.onStep?.("old");
  const s = await sourceSigner("solana");
  if (s.address !== main.source) throw new Error("Switch your Solana wallet back to the one that opened your STARKPad account, then try again. Nothing was signed.");
  const rec = knownRecord("solana", s.address, 1);
  const old = await unlockVirtualAccount("solana", s.address, s.sign, 1, rec?.address ?? null);
  rememberAddress("solana", old.source, 1, old.address, old.matched || !!rec?.confirmed);

  // 3. everything above zero, amounts read fresh on chain, moved in one transaction
  const { s: sn, provider } = await sdk();
  const listed = (await readHoldings(old.address)).filter((h) => { try { return BigInt(h.raw) > 0n; } catch { return false; } });
  const balanceOf = async (token: string) => { const r = await provider.callContract({ contractAddress: token, entrypoint: "balance_of", calldata: [old.address] }); return BigInt(r[0]) + (BigInt(r[1] ?? "0x0") << 128n); };
  const holdings = await Promise.all(listed.map(async (h) => ({ ...h, raw: (await balanceOf(h.address).catch(() => BigInt(h.raw))).toString() })));
  const worth = aboveDust(holdings, STRK.address);
  if (!worth.length) return { from: old.address, to, hash: null, moved: [] };
  o.onStep?.("moving");

  const acct = new sn.Account({ provider, address: old.address, signer: old.privateKey, cairoVersion: "1" });
  const deployPayload = { classHash: VIRTUAL_ACCOUNT_CLASS, constructorCalldata: virtualCtorCalldata(old.publicKey), addressSalt: old.publicKey, contractAddress: old.address };
  const guard = (calls: MoveCall[]) => { if (!onlyTransfersTo(calls, to)) throw new Error("The move was built wrong and was stopped before signing. Nothing was sent."); };

  const io: MoveIo = {
    deployed: () => provider.getClassHashAt(old.address).then(() => true, () => false),
    estimate: async (calls, withDeploy) => {
      try {
        if (withDeploy) {
          const [d, i] = await acct.estimateFeeBulk([{ type: sn.TransactionType.DEPLOY_ACCOUNT, payload: deployPayload }, { type: sn.TransactionType.INVOKE, payload: toJs(calls) }], { tip: 0n });
          return { deploy: d.overall_fee, invoke: i.overall_fee };
        }
        return { deploy: 0n, invoke: (await acct.estimateInvokeFee(toJs(calls), { tip: 0n })).overall_fee };
      } catch (e) { throw refused(e); }
    },
    deploy: async () => {
      let hash: string;
      try { hash = (await acct.deployAccount(deployPayload, { tip: 0n })).transaction_hash; } catch (e) { throw refused(e); }
      const r = await waitStarknetTx(hash, 120_000);
      if (r.state !== "succeeded") throw new Error(`Getting that account ready ${r.state === "reverted" ? `failed${r.reason ? `: ${r.reason}` : ""}` : "is still pending"}. Nothing else was sent.`);
    },
    strkBalance: () => balanceOf(STRK.address),
    execute: async (calls) => {
      guard(calls);
      let bounds;
      try { bounds = (await acct.estimateInvokeFee(toJs(calls), { tip: 0n })).resourceBounds; } catch (e) { throw refused(e); }
      try { return (await acct.execute(toJs(calls), { tip: 0n, resourceBounds: bounds })).transaction_hash; }
      catch (e) {
        const msg = String((e as Error)?.message ?? e);
        if (/fetch|network|timed? ?out|ECONN|socket|\b(429|50[0-9])\b|rate.?limit/i.test(msg)) throw new Error(LOST);
        throw refused(e);
      }
    },
    viaFeeToken: (deployed) => viaFeeToken({ sn, acct, address: old.address, publicKey: old.publicKey, holdings, to, deployed, guard }),
  };
  const r = await moveEverything(holdings, to, old.address, STRK.address, io);
  const w = await waitStarknetTx(r.hash);
  if (w.state === "reverted") throw new Error(`The move was refused on chain${w.reason ? `: ${w.reason}` : ""}. Nothing left that account.`);
  if (w.state === "timeout") throw new Error("The move is still confirming. Check your account in a minute.");
  reconnectVirtual(); // the page trades from the one account the funds landed in
  return { from: old.address, to, hash: r.hash, moved: worth };
}

/** The same move with the network fee paid in a token the old account holds (AVNU's fee service), when its STRK can't
 *  pay. Two quotes: the first learns the fee, the second keeps just that fee x 1.5 of the token. What is signed is
 *  rebuilt and checked by lib/starknet/paymaster.ts verifyPrepared. Resolves null when no held token can pay. */
async function viaFeeToken(c: {
  sn: typeof import("starknet");
  acct: InstanceType<typeof import("starknet")["Account"]>;
  address: string;
  publicKey: string;
  holdings: MoveHolding[];
  to: string;
  deployed: boolean;
  guard: (calls: MoveCall[]) => void;
}): Promise<string | null> {
  const pm = new c.sn.PaymasterRpc({ nodeUrl: PAYMASTER_URL });
  const deployment: PmDeployment | null = c.deployed ? null : { address: c.address, class_hash: VIRTUAL_ACCOUNT_CLASS, salt: c.publicKey, calldata: virtualCtorCalldata(c.publicKey).map(fhex), version: 1 };
  const nowSec = () => Math.floor(Date.now() / 1000);
  const heldOf = (token: string) => c.holdings.reduce((s, h) => { try { return BigInt(h.address) === BigInt(token) ? BigInt(h.raw) : s; } catch { return s; } }, 0n);
  // (USDC first, as the fee service list orders it)
  for (const g of [...GAS_TOKENS].sort((a, b) => (BigInt(a.address) === BigInt(USDC.address) ? -1 : BigInt(b.address) === BigInt(USDC.address) ? 1 : 0))) {
    const held = heldOf(g.address);
    if (held <= 0n) continue;
    const quote = async (keep: bigint) => {
      const calls = moveAllCalls(c.holdings, c.to, c.address, { [g.address]: keep }, STRK.address);
      if (!calls.length) return null;
      c.guard(calls);
      const parameters = { version: "0x1" as const, feeMode: { mode: "default" as const, gasToken: g.address }, timeBounds: { executeAfter: nowSec() - 60, executeBefore: nowSec() + PAYMASTER_WINDOW_S } };
      const invoke = { userAddress: c.address, calls: toJs(calls) };
      const prep = await pm.buildTransaction(deployment ? { type: "deploy_and_invoke", deployment, invoke } : { type: "invoke", invoke }, parameters);
      const v = verifyPrepared(prep, { account: c.address, calls, gas: g, nowSec: nowSec(), deployment });
      return { calls, prep, v };
    };
    // first quote: keep enough of the token for any fee (at most its cap), to learn the real one
    let first;
    try { first = await quote(held > g.maxFeeRaw ? g.maxFeeRaw : held / 2n); }
    catch (e) {
      if ((e as { overCap?: boolean })?.overCap) continue;
      const f = classifyPaymasterError(e, 0);
      if (f.kind === "fee" || f.kind === "price") continue;
      if (f.kind === "calls") throw new Error(`The move would fail on chain${f.reason ? `: ${f.reason}` : ""}. Nothing was sent.`);
      return null; // the service can't help right now
    }
    if (!first) continue;
    // second quote: keep only the quoted fee x 1.5, so what is left after the move is dust
    let pick = first;
    const keep = feeTokenKeep(first.v.feeRaw, held);
    if (keep < (held > g.maxFeeRaw ? g.maxFeeRaw : held / 2n)) {
      try { const second = await quote(keep); if (second && second.v.feeRaw <= keep) pick = second; } catch { /* the first quote still stands */ }
    }
    if (pick.v.before - nowSec() < 20) continue; // aged out while quoting
    const sig = await c.acct.signMessage(pick.v.typedData as never);
    const signature = Array.isArray(sig) ? sig.map(fhex) : [fhex((sig as { r: bigint }).r), fhex((sig as { s: bigint }).s)];
    const signed = { userAddress: c.address, typedData: pick.prep.type === "deploy" ? (pick.v.typedData as never) : pick.prep.typed_data, signature };
    try {
      const r = await pm.executeTransaction(deployment ? { type: "deploy_and_invoke", deployment, invoke: signed } : { type: "invoke", invoke: signed }, pick.prep.parameters);
      return r.transaction_hash;
    } catch (e) {
      const f = classifyPaymasterError(e, pick.calls.length);
      if (f.kind === "fee") continue; // not enough of this token after all: nothing was sent, the next one
      if (f.kind === "price") throw new Error("The network fee moved while signing. Press Recover again: nothing was sent.");
      if (f.kind === "calls") throw new Error(`The move would fail on chain${f.reason ? `: ${f.reason}` : ""}. Nothing was sent.`);
      throw new Error(LOST);
    }
  }
  return null;
}

type SnLib = typeof import("starknet");
let lib: Promise<{ s: SnLib; provider: InstanceType<SnLib["RpcProvider"]> }> | null = null;
function sdk() {
  return (lib ??= import("starknet").then((s) => ({
    s,
    provider: new s.RpcProvider({ nodeUrl: new URL(withBase("/api/starknet/rpc"), window.location.href).toString(), chainId: s.constants.StarknetChainId.SN_MAIN, blockIdentifier: s.BlockTag.PRE_CONFIRMED }),
  })));
}
