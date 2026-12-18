// "Recover funds from before 9 Dec" (owner 2026-12-10). A Solana wallet's account opened with the first unlock text
// still holds funds; they move to the wallet's one account in ONE transaction. Pure (tests run it with a fake chain):
//   - the reserve kept for the network fee is the REAL fee of the exact calls (a dry run; with the account's deploy
//     first when it isn't on chain yet) x 1.5, at least 0.005 STRK. The old fixed 0.3 STRK refused a 0.2141 STRK
//     account although a few transfers cost well under 0.05 STRK;
//   - STRK that can't cover even that: the fee is paid in another token through the fee service, keeping the quoted
//     fee x 1.5 of that token (lib/client/virtualRecover.ts);
//   - "dust" (what a move leaves behind, too small to move again) never shows a recovery row.
// Imports nothing.

/** The fee kept for the move: the dry run's fee x 1.5 (gas price moves), never below this. */
export const MOVE_MIN_STRK_RESERVE = 5_000_000_000_000_000n; // 0.005 STRK
export const MOVE_FEE_MARGIN_BPS = 15_000n; // x1.5
/** At or below this, STRK left in an account is dust: about what a move's fee reserve leaves behind. */
export const DUST_STRK = 50_000_000_000_000_000n; // 0.05 STRK
/** Any other token priced below this (USD) is dust; an unpriced one counts whenever it is above zero. */
export const DUST_USD = 0.05;

export interface MoveHolding { address: string; raw: string; symbol?: string; amount?: number; usd?: number }
export interface MoveCall { contract_address: string; entry_point: "transfer"; calldata: string[] }

const FELT = /^0x[0-9a-fA-F]{1,64}$/;
const num = (a: string) => BigInt(a);
const hex = (v: bigint) => "0x" + v.toString(16);
const MASK = (1n << 128n) - 1n;
const rawOf = (h: MoveHolding): bigint => { try { return BigInt(h.raw); } catch { return 0n; } };

/** The fee kept for a move whose dry run costs `fee` (STRK raw). */
export function moveReserve(fee: bigint): bigint {
  const r = (fee * MOVE_FEE_MARGIN_BPS + 9_999n) / 10_000n;
  return r > MOVE_MIN_STRK_RESERVE ? r : MOVE_MIN_STRK_RESERVE;
}

/** The holdings worth recovering (above dust), biggest first by USD where known. */
export function aboveDust(holdings: readonly MoveHolding[], strk: string): MoveHolding[] {
  const S = FELT.test(strk) ? num(strk) : -1n;
  return holdings
    .filter((h) => {
      if (!FELT.test(h.address)) return false;
      const r = rawOf(h);
      if (r <= 0n) return false;
      if (num(h.address) === S) return r > DUST_STRK;
      return typeof h.usd === "number" && Number.isFinite(h.usd) ? h.usd >= DUST_USD : true;
    })
    .sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
}

/** One transfer per token held (above zero), STRK last, keeping `keep` (raw, by token address) of each. Throws when
 *  `to` is not a real address or is the account itself. */
export function moveAllCalls(holdings: readonly MoveHolding[], to: string, from: string, keep: Readonly<Record<string, bigint>> = {}, strk?: string): MoveCall[] {
  if (!FELT.test(to) || num(to) === 0n) throw new Error("No account to move to.");
  if (FELT.test(from) && num(from) === num(to)) throw new Error("This is already your account.");
  const bal = new Map<bigint, bigint>();
  for (const h of holdings) {
    if (!FELT.test(h.address)) continue;
    const r = rawOf(h);
    if (r > 0n) bal.set(num(h.address), r); // one line per token (a repeat is the same balance)
  }
  const kept = new Map<bigint, bigint>();
  for (const [t, v] of Object.entries(keep)) if (FELT.test(t) && v > 0n) kept.set(num(t), v);
  const S = strk && FELT.test(strk) ? num(strk) : null;
  const order = [...bal.keys()].sort((a, b) => (a === S ? 1 : b === S ? -1 : 0));
  const calls: MoveCall[] = [];
  for (const t of order) {
    const amount = bal.get(t)! - (kept.get(t) ?? 0n);
    if (amount <= 0n) continue;
    calls.push({ contract_address: hex(t), entry_point: "transfer", calldata: [hex(num(to)), hex(amount & MASK), hex(amount >> 128n)] });
  }
  return calls;
}

/** Every call is a plain transfer of a held token to `to`, and nothing else (checked before anything is signed). */
export function onlyTransfersTo(calls: readonly MoveCall[], to: string): boolean {
  return calls.length > 0 && calls.every((c) => c.entry_point === "transfer" && c.calldata.length === 3 && FELT.test(c.calldata[0]) && num(c.calldata[0]) === num(to));
}

/** The chain, injected (lib/client/virtualRecover.ts: starknet.js through the site's RPC relay; tests: a fake). */
export interface MoveIo {
  deployed(): Promise<boolean>;
  /** Dry run of the exact calls (with the account's deploy first when `withDeploy`): each fee in STRK raw. Throws
   *  with `noGas: true` when STRK can't cover it. */
  estimate(calls: MoveCall[], withDeploy: boolean): Promise<{ deploy: bigint; invoke: bigint }>;
  /** Creates the account (its own transaction, paid in STRK) and waits for it. */
  deploy(): Promise<void>;
  /** The STRK balance now (read again after a deploy). */
  strkBalance(): Promise<bigint>;
  /** Signs and sends the calls, fee in STRK; resolves with the transaction hash. */
  execute(calls: MoveCall[]): Promise<string>;
  /** STRK can't pay: the same move with the fee paid in another token (resolves with the hash), or null when no
   *  token can. */
  viaFeeToken(deployed: boolean): Promise<string | null>;
}
export const isNoGas = (e: unknown) => (e as { noGas?: boolean } | null)?.noGas === true;

/**
 * Everything → `to` in one transaction. STRK pays when it covers the dry run's fee x 1.5 (plus the deploy's, for an
 * account not on chain yet); otherwise the fee token path. Throws "nothing to move" / "can't pay" before anything
 * is signed.
 */
export async function moveEverything(holdings: readonly MoveHolding[], to: string, from: string, strk: string, io: MoveIo): Promise<{ hash: string; feeIn: "STRK" | "token"; reserve: bigint | null }> {
  const S = num(strk);
  const strkOf = (list: readonly MoveHolding[]) => list.reduce((s, h) => (FELT.test(h.address) && num(h.address) === S ? rawOf(h) : s), 0n);
  const held = strkOf(holdings);
  // a dry run needs real amounts: keep the minimum for now (a transfer costs the same whatever its amount)
  const draft = moveAllCalls(holdings, to, from, { [strk]: held < MOVE_MIN_STRK_RESERVE ? held : MOVE_MIN_STRK_RESERVE }, strk);
  if (!draft.length && held <= MOVE_MIN_STRK_RESERVE) throw new Error("Nothing to move: what is left there is too small to pay a network fee.");
  let deployed = await io.deployed();
  let fee: { deploy: bigint; invoke: bigint } | null = null;
  if (draft.length) {
    try { fee = await io.estimate(draft, !deployed); }
    catch (e) { if (!isNoGas(e)) throw e; }
  }
  if (fee) {
    let reserve = moveReserve(fee.invoke);
    const deployCost = deployed ? 0n : moveReserve(fee.deploy);
    if (held > reserve + deployCost) {
      let now = held;
      if (!deployed) { await io.deploy(); deployed = true; now = await io.strkBalance(); }
      const withStrk = (list: readonly MoveHolding[], v: bigint) => [...list.filter((h) => !(FELT.test(h.address) && num(h.address) === S)), { address: strk, raw: v.toString() }];
      const list = withStrk(holdings, now);
      let calls = moveAllCalls(list, to, from, { [strk]: reserve }, strk);
      // the final calls dry-run again: a fee that rose past the reserve keeps more (once)
      try {
        const again = await io.estimate(calls, false);
        if (again.invoke > reserve - reserve / 3n) { reserve = moveReserve(again.invoke); calls = moveAllCalls(list, to, from, { [strk]: reserve }, strk); }
      } catch (e) { if (!isNoGas(e)) throw e; }
      if (calls.length && now > reserve) {
        try { return { hash: await io.execute(calls), feeIn: "STRK", reserve }; }
        catch (e) { if (!isNoGas(e)) throw e; /* refused for lack of STRK, nothing sent: the fee token path */ }
      }
    }
  }
  const h = await io.viaFeeToken(deployed);
  if (h) return { hash: h, feeIn: "token", reserve: null };
  throw new Error("There isn't enough in that account to pay the network fee for the move (it needs a little STRK, or about 0.05 USDC). Nothing was sent.");
}

/** The fee-token path keeps the service's quoted fee x 1.5 of that token (at most what is held). */
export function feeTokenKeep(quotedFee: bigint, held: bigint): bigint {
  const k = (quotedFee * MOVE_FEE_MARGIN_BPS + 9_999n) / 10_000n;
  return k < held ? k : held;
}
