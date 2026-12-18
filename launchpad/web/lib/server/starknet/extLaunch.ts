import "server-only";
import crypto from "node:crypto";
import { hash } from "starknet";
import { hexFelt, sameAddress, snAddress, type SnCall } from "../../starknet/encode";
import { EXT, MAX_WALLETS, exactOuts, extLaunchCalls, receivedInOrder, nameError, pctOfSupply, planLegs, shortString, startTick, strkUsdOf, tickerError } from "../../starknet/extLaunch";
import { bundleAppFeeFor } from "./fees";
import { snCall } from "./rpc";
import { simulateCalls } from "./sim";

/**
 * Plans a launch on the other Ekubo launchpad (lib/starknet/extLaunch.ts) for the creator's own wallet: reads the
 * factory live (paused, fee, token class, pool guard), predicts the token address, plans the opening buys, dry-runs the
 * whole transaction on current mainnet state and returns the calls with each buy's exact minimum. Nothing is signed or
 * sent here. Refuses when the factory changed under us (another guard or a pause): the tool never guesses.
 */
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });

/** The opening buys together: at most this share of supply (as the STARKPad curve's own opening cap). */
export const MAX_OPENING_PCT = 25;

export interface ExtLaunchPlan {
  token: string; name: string; symbol: string;
  calls: SnCall[];
  feeStrk: number; strkUsd: number; startMcapUsd: number;
  legs: { to: string; strk: string; tokens: string; pct: number }[];
  openingPct: number;
  appFee: { bps: number; amount: string; to: string } | null;
  /** STRK the wallet spends: creation fee + buys + app fee (gas aside) */
  spendStrk: number;
  factory: string; treasury: string;
  sim: { ok: boolean; simulated: boolean; revertReason?: string; feeStrk: number };
}

function strkRaw(s: unknown, what: string): bigint {
  const t = String(s ?? "").trim();
  if (!t) return 0n;
  const m = /^(\d{1,9})(?:\.(\d{1,18}))?$/.exec(t);
  if (!m) throw bad(`${what}: a plain STRK amount`);
  return BigInt(m[1] + (m[2] ?? "").padEnd(18, "0"));
}

export async function planExtLaunch(b: Record<string, unknown>): Promise<ExtLaunchPlan> {
  const creator = snAddress(String(b.creator ?? ""));
  if (!creator) throw bad("connect a Starknet wallet");
  const name = String(b.name ?? "").trim(), symbol = String(b.symbol ?? "").trim().toUpperCase();
  const nErr = nameError(name) || tickerError(symbol);
  if (nErr) throw bad(nErr);
  const buy = strkRaw(b.buyStrk, "buy");
  const listIn = Array.isArray(b.wallets) ? b.wallets : [];
  if (listIn.length > MAX_WALLETS) throw bad(`at most ${MAX_WALLETS} wallets`);
  const wallets = listIn.map((w) => snAddress(String(w ?? "")));
  if (wallets.some((w) => !w)) throw bad("a wallet isn't a Starknet address");
  if (wallets.length && buy <= 0n) throw bad("add a buy amount to send tokens to wallets");

  // The factory as it is now: a pause, another guard or class, and the fee it charges ($ target in STRK).
  const [paused, guard, cls, fee, target, treasury] = await Promise.all([
    snCall(EXT.factory, "paused"), snCall(EXT.factory, "pool_guard"), snCall(EXT.factory, "memecoin_class_hash"),
    snCall(EXT.factory, "platform_deploy_fee"), snCall(EXT.factory, "target_deploy_fee_usd_micro"), snCall(EXT.factory, "treasury"),
  ]);
  if (BigInt(paused[0]) !== 0n) throw bad("launches are paused on that launchpad right now", 409);
  if (!sameAddress(guard[0], EXT.guard)) throw bad("that launchpad changed its pool contract; this tool needs an update before it can launch there", 409);
  const feeRaw = BigInt(fee[0]) + (BigInt(fee[1] ?? "0x0") << 128n);
  if (feeRaw <= 0n || feeRaw > 1_000n * 10n ** 18n) throw bad("that launchpad's creation fee looks wrong right now; try again later", 409);
  const strkUsd = strkUsdOf(feeRaw, BigInt(target[0]));
  const tick = startTick(strkUsd);

  const salt = hexFelt(BigInt("0x" + crypto.randomBytes(30).toString("hex")));
  const ctor = [creator, EXT.factory, shortString(name)!, shortString(symbol)!, hexFelt(EXT.supply & ((1n << 128n) - 1n)), hexFelt(EXT.supply >> 128n)];
  const token = snAddress(hash.calculateContractAddressFromHash(salt, cls[0], ctor, EXT.factory));
  if (!token) throw bad("couldn't work out the token address");

  // Opening buys: no list = all to the creator.
  const legs = buy > 0n ? planLegs(buy, wallets.length ? wallets : [creator], tick.priceStrk) : [];
  const estPct = pctOfSupply(legs.reduce((a, l) => a + l.estTokensRaw, 0n));
  if (estPct > MAX_OPENING_PCT) throw bad(`your opening buys would take about ${estPct.toFixed(1)}% of supply; the most is ${MAX_OPENING_PCT}%`);
  // STARKPad's bundle fee on buys that go to OTHER wallets (not on the creator's own buy), as on the curve launcher.
  const others = legs.filter((l) => !sameAddress(l.to, creator)).reduce((a, l) => a + l.strkRaw, 0n);
  const appFee = others > 0n ? await bundleAppFeeFor(others, creator) : null;
  const feeCall = (a: { to: string; amount: bigint }): SnCall => ({ contract_address: EXT.strk, entry_point: "transfer", calldata: [hexFelt(BigInt(a.to)), hexFelt(a.amount & ((1n << 128n) - 1n)), hexFelt(a.amount >> 128n)] });

  const base = { creator, name, symbol, salt, token, feeRaw, tick };
  const dry = [...extLaunchCalls({ ...base, legs }), ...(appFee ? [feeCall(appFee)] : [])];
  const s = await simulateCalls(creator, dry);
  let calls = dry;
  let outs: bigint[] = legs.map((l) => l.estTokensRaw);
  if (s.ok && legs.length) {
    const exact = exactOuts(legs, receivedInOrder(s.events, token));
    if (!exact) throw bad("the dry run didn't show every opening buy; try again", 502);
    outs = exact;
    // Same transaction as the pool's creation: nothing can trade in between, so each minimum is its exact output
    // (0.1% under it for rounding).
    calls = [...extLaunchCalls({ ...base, legs: legs.map((l, i) => ({ ...l, minOutRaw: exact[i] - exact[i] / 1000n })) }), ...(appFee ? [feeCall(appFee)] : [])];
  }
  const legsOut = legs.map((l, i) => ({ to: l.to, strk: String(l.strkRaw), tokens: String(outs[i]), pct: pctOfSupply(outs[i]) }));
  const total = legs.reduce((a, l) => a + l.strkRaw, 0n);
  return {
    token, name, symbol, calls,
    feeStrk: Number(feeRaw) / 1e18, strkUsd, startMcapUsd: EXT.startMcapUsd,
    legs: legsOut,
    openingPct: legsOut.reduce((a, l) => a + l.pct, 0),
    appFee: appFee ? { bps: appFee.bps, amount: String(appFee.amount), to: appFee.to } : null,
    spendStrk: Number(feeRaw + total + (appFee?.amount ?? 0n)) / 1e18,
    factory: EXT.factory, treasury: snAddress(treasury[0]),
    sim: { ok: s.ok, simulated: true, revertReason: s.revertReason, feeStrk: Number(s.feeFri) / 1e18 },
  };
}
