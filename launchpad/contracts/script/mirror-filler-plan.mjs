// The Express bot's brain, pure (tested in web/scripts/mirror-express.test.mjs): from a snapshot of the
// chains, what to do this tick. contracts/script/mirror-filler.mjs reads the snapshot and sends.
//
// Money only ever moves in a loop the buyers started:
//   buy  : USDC in on Arc -> the bot buys the real token on Robinhood (USDG via KyberSwap) and deposits it
//          to the vault for the Express -> minted 1:1 on Arc -> the waiting order fills / stock refills.
//          The buyer's USDC (now free in the Express) is taken and bridged back to pay for that purchase.
//   sell : Uni token in on Arc -> paid from free USDC at once; the Uni tokens beyond the buffer are
//          redeemed home, the real tokens sold for USDG, and the USDC bridged back to the Express.
//
// Snapshot (all amounts raw bigint; prices USD per whole token, number):
//   tokens[]: { symbol, token, underlying, decimals, priceUsd, fresh, bal, held, owed, free, inflight,
//               minDeposit, homeBal }            // homeBal: real tokens in the bot's Robinhood wallet
//   express: { usdcBal, usdcHeld, usdcOwed, freeUsdc, pending: [{ id, buy, token, owed, fee, fillable }] }
//   bot: { usdgRh, ethRh, usdcArc, bridging, ethLow } // bridging: a bridge in flight; ethLow: can't pay a CCIP deposit fee
//   cfg: { bufferUsd: {SYM: usd} | number, usdcBufferUsd, minLotUsd, maxBuyUsd, takeAboveUsd, dailyLeftUsd }

const usd6 = (x) => BigInt(Math.round(x * 1e6));
const toUsd = (raw, decimals, priceUsd) => (Number(raw) / 10 ** decimals) * priceUsd;
const toRaw = (usd, decimals, priceUsd) => BigInt(Math.floor((usd / priceUsd) * 1e8)) * 10n ** BigInt(decimals) / 100_000_000n;
const bufferOf = (cfg, sym) => (typeof cfg.bufferUsd === "number" ? cfg.bufferUsd : cfg.bufferUsd?.[sym] ?? 0);

/** @returns {{ kind: string, [k: string]: unknown }[]} in the order to send */
export function planTick(s) {
  const { cfg } = s;
  const out = [];
  // 1. Fill every waiting order whose due amount is here (anyone may settle; the chain re-checks).
  for (const o of s.express.pending) if (o.fillable) out.push({ kind: "settle", id: o.id });

  let usdg = s.bot.usdgRh; // 6 dp, like USDC
  let budget = cfg.dailyLeftUsd;
  // 2. Stock: owed to waiting buys + the buffer, less what's here or already on its way.
  for (const t of s.tokens) {
    if (!t.fresh || !(t.priceUsd > 0)) continue;
    const want = t.owed + t.held + toRaw(bufferOf(cfg, t.symbol), t.decimals, t.priceUsd);
    // real tokens already in the bot's wallet count: they're deposited below, never bought twice
    const have = t.bal + t.inflight + (t.homeBal >= t.minDeposit ? t.homeBal : 0n);
    if (want <= have) continue;
    let usd = toUsd(want - have, t.decimals, t.priceUsd) * 1.01; // 1% for the route and rounding
    const waiting = t.owed > 0n;
    if (usd < cfg.minLotUsd) {
      if (!waiting) continue; // a buffer top-up this small isn't worth the CCIP fee
      usd = cfg.minLotUsd; // a buyer is waiting: buy a full lot (the rest becomes stock)
    }
    if (s.bot.ethLow) {
      out.push({ kind: "short", symbol: t.symbol, needUsd: toUsd(want - have, t.decimals, t.priceUsd), reason: "eth" });
      continue;
    }
    const reason = budget < 1 ? "daily limit" : Number(usdg) / 1e6 < 1 ? "float" : null;
    usd = Math.min(usd, cfg.maxBuyUsd, budget, Number(usdg) / 1e6);
    if (usd < 1) {
      out.push({ kind: "short", symbol: t.symbol, needUsd: toUsd(want - have, t.decimals, t.priceUsd), reason: reason ?? "float" });
      continue;
    }
    usdg -= usd6(usd);
    budget -= usd;
    out.push({ kind: "buyHome", symbol: t.symbol, underlying: t.underlying, usdgIn: usd6(usd) });
  }
  // Real tokens already in the bot's Robinhood wallet: a deposit for the Express (if it needs them) or
  // proceeds of a redeem (sold for USDG).
  for (const t of s.tokens) {
    if (t.homeBal <= 0n) continue;
    const want = t.owed + t.held + (t.fresh ? toRaw(bufferOf(cfg, t.symbol), t.decimals, t.priceUsd) : 0n);
    if (want > t.bal + t.inflight && t.homeBal >= t.minDeposit) {
      if (!s.bot.ethLow) out.push({ kind: "deposit", symbol: t.symbol, underlying: t.underlying, amount: t.homeBal });
    } else if (t.fresh && t.priceUsd > 0) out.push({ kind: "sellHome", symbol: t.symbol, underlying: t.underlying, amount: t.homeBal }); // never sold without a price
  }

  // 3. USDC on Arc: keep a buffer for instant sells; send the rest home to pay for purchases; bring
  //    USDC back when sells are waiting or the buffer runs low.
  if (!s.bot.bridging) {
    const e = s.express;
    const buffer = usd6(cfg.usdcBufferUsd);
    const shortSells = e.usdcOwed + e.usdcHeld > e.usdcBal ? e.usdcOwed + e.usdcHeld - e.usdcBal : 0n;
    const gasKeep = usd6(2);
    const arcSpare = s.bot.usdcArc > gasKeep ? s.bot.usdcArc - gasKeep : 0n; // e.g. a take whose bridge home failed
    if (shortSells > 0n || e.freeUsdc < buffer / 2n) {
      let need = shortSells + (buffer > e.freeUsdc ? buffer - e.freeUsdc : 0n);
      if (arcSpare >= usd6(1)) { // already on Arc: straight back to the Express, no bridge
        const x = arcSpare < need ? arcSpare : need;
        out.push({ kind: "sendArcUsdc", usdc: x });
        need -= x;
      }
      const send = need < usdg ? need : usdg;
      if (send >= usd6(1)) out.push({ kind: "bridgeToArc", usdg: send });
      else if (need > 0n && shortSells > 0n && arcSpare < usd6(1)) out.push({ kind: "short", symbol: "USDC", needUsd: Number(need) / 1e6, reason: "float" });
    } else if (arcSpare >= usd6(cfg.takeAboveUsd)) {
      out.push({ kind: "bridgeHome", usdc: arcSpare }); // retry a bridge home that failed after its take
    } else if (e.freeUsdc > buffer + usd6(cfg.takeAboveUsd)) {
      const take = e.freeUsdc - buffer;
      const lim = usd6(budget);
      out.push({ kind: "takeAndBridgeHome", usdc: take < lim ? take : lim });
    }
  }
  // 4. Uni tokens piling up beyond the buffer (from sells) while USDC is short: redeem home to sell.
  const usdcShort = s.express.usdcOwed + s.express.usdcHeld > s.express.usdcBal || s.express.freeUsdc < usd6(cfg.usdcBufferUsd) / 2n;
  if (usdcShort && s.bot.usdgRh < usd6(cfg.minLotUsd)) {
    for (const t of s.tokens) {
      if (!t.fresh) continue;
      const keep = toRaw(bufferOf(cfg, t.symbol), t.decimals, t.priceUsd);
      const extra = t.free > keep ? t.free - keep : 0n;
      if (toUsd(extra, t.decimals, t.priceUsd) >= cfg.minLotUsd && extra >= t.minDeposit) out.push({ kind: "redeem", symbol: t.symbol, token: t.token, amount: extra });
    }
  }
  return out;
}

export const _test = { toRaw, toUsd };
