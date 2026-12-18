// The Starknet side of hook-keeper.mjs: a driver for the Cairo port of UniOracleHook
// (web/cairo/oracle_pool/src/oracle_ext.cairo, UniOracleExtension). Same jobs as the EVM driver (fills in id order,
// pushes signed and recorded, foreign pushes found, pause), same semantics; the Arc replay side doesn't change.
// Calldata and event data are encoded here by hand: starknet.js won't take arrays of signed ints.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const req = createRequire(path.join(here, "../../web/package.json"));
const { RpcProvider, Account, hash: snHash, num } = req("starknet");

export const P = 2n ** 251n + 17n * 2n ** 192n + 1n;
const PRAGMA_MAINNET = "0x2a85bd616f912537c50a49a4076db02c00b29b2cdc8a197ce92ed1837fa875b"; // Pragma oracle (Starknet mainnet)
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"; // the gas coin (same on mainnet + Sepolia)
const PAIR_STRK_USD = "0x5354524b2f555344"; // 'STRK/USD' (SpotEntry)
const SEL = Object.fromEntries(["Fill", "PricePushed", "LayoutPushed", "FeesPushed"].map((n) => [n, snHash.getSelectorFromName(n)]));
const MASK128 = (1n << 128n) - 1n;

/** a signed int as a felt (negative: P - |x|) */
export const felt = (x) => (BigInt(x) < 0n ? P + BigInt(x) : BigInt(x)).toString();
const signed = (f) => { const v = BigInt(f); return v > P / 2n ? v - P : v; };
const u256 = (x) => [(BigInt(x) & MASK128).toString(), (BigInt(x) >> 128n).toString()];
const span = (xs, enc) => [String(xs.length), ...xs.flatMap(enc)];
const bool = (b) => (b ? "1" : "0");

/** calldata for the three pushes, from the EVM keeper's args (same order) */
export function encodePush(fn, args, syncA) {
  if (fn === "pushLayout") {
    const [ts, tokenIs0, lo, hi, words, bits, ticks, nets] = args;
    return { entrypoint: "push_layout", calldata: [felt(ts), bool(tokenIs0), felt(lo), felt(hi), ...span(words, (w) => [felt(w)]), ...span(bits, u256), ...span(ticks, (t) => [felt(t)]), ...span(nets, (n) => [felt(n)])] };
  }
  if (fn === "pushFees") return { entrypoint: "push_fees", calldata: args.map((x) => String(x)) };
  if (fn === "pushPrice") {
    const [sqrtPriceX96, tick, liquidity, mirrored, rate] = args;
    return { entrypoint: "push_price", calldata: [...u256(sqrtPriceX96), felt(tick), String(liquidity), String(mirrored), ...u256(rate), bool(syncA)] };
  }
  throw new Error(`no Starknet push ${fn}`);
}

/** a Fill event (keys: selector, id, taker; data as in oracle_ext.cairo) in the EVM keeper's shape */
export function decodeFill(e) {
  const d = e.data.map(BigInt);
  const w = (i) => d[i] + (d[i + 1] << 128n);
  return {
    id: Number(BigInt(e.keys[1])), taker: num.toHex(e.keys[2]),
    isBuy: d[0] === 1n, amountIn: w(1), amountOut: w(3), homeFee: w(5), mirrored: d[7],
    homeZeroForOne: d[8] === 1n, homeAmountSpecified: signed(d[9]), homeAmountOther: w(10), path: Number(d[12]),
    block: BigInt(e.block_number), tx: e.transaction_hash,
  };
}

// one nonce line per pusher account in this process (the registry runs one driver per token, all pushing from the same
// account): sends on one account go one after another, each taking the next nonce
const LINES = new Map();
const lineOf = (address) => { const k = BigInt(address).toString(16); if (!LINES.has(k)) LINES.set(k, { nonce: null, tail: Promise.resolve() }); return LINES.get(k); };

/**
 * p: { kind: "starknet", rpc: [url], hook, fromBlock?, syncA? (default true) }
 * keys: { pusher: {address, key}, guardian?: {address, key} }
 */
export function starknetDriver(p, keys, log) {
  const provider = new RpcProvider({ nodeUrl: p.rpc[0] });
  const acct = (k) => new Account({ provider, address: k.address, signer: k.key });
  const pusher = acct(keys.pusher);
  const guardian = keys.guardian ? acct(keys.guardian) : null;
  const call = async (entrypoint, calldata = [], blockIdentifier = "latest") => (await provider.callContract({ contractAddress: p.hook, entrypoint, calldata }, blockIdentifier)).map(BigInt);
  async function events(sel, from, to) {
    const out = [];
    let continuation_token;
    do {
      const r = await provider.getEvents({ address: p.hook, from_block: { block_number: Number(from) }, to_block: to === "latest" ? "latest" : { block_number: Number(to) }, keys: [[sel]], chunk_size: 1000, continuation_token });
      out.push(...r.events);
      continuation_token = r.continuation_token;
    } while (continuation_token);
    return out;
  }
  const line = lineOf(keys.pusher.address);
  const fees = {};
  return {
    address: p.hook,
    chunk: 5000n,
    head: async () => BigInt((await provider.getBlockLatestAccepted()).block_number),
    // Home: sqrt_price_x96 u256 (2), tick, liquidity, mirrored, pushed_at, epoch
    mirrored: async () => Number((await call("home"))[4]),
    fills: async (block) => Number((await call("fills", [], block != null ? Number(block) : "latest"))[0]),
    // Limits: min_fill_quote, max_fill_tokens, max_fill_quote, window_tokens_out, window_quote_out, window, max_age, ...
    maxAge: async () => Number((await call("limits"))[6]),
    inventory: async () => { const r = await call("inventory"); return [(r[0] + (r[1] << 128n)).toString(), (r[2] + (r[3] << 128n)).toString()]; },
    /** the first of `hashes` with a receipt: { status: "success" | "reverted", hash } (a reverted push is sent again) */
    async receipt(hashes) {
      for (const h of hashes) {
        const rc = await provider.getTransactionReceipt(h).catch(() => null);
        const x = rc?.value ?? rc;
        if (x?.execution_status) return { status: x.execution_status === "SUCCEEDED" ? "success" : "reverted", hash: h, reason: x.revert_reason };
      }
      return null;
    },
    fillLogs: async (from, to) => (await events(SEL.Fill, from, to)).map(decodeFill),
    pushLogs: async (from, to) => (await Promise.all(["PricePushed", "LayoutPushed", "FeesPushed"].map(async (name) => (await events(SEL[name], from, to)).map((e) => ({ name, tx: e.transaction_hash }))))).flat(),
    /** returns the tx hash; recorded by the caller as soon as it returns (before inclusion, so before its event) */
    async send(fn, args) {
      const exec = async (syncA) => {
        line.nonce ??= BigInt(await pusher.getNonce());
        const call = { contractAddress: p.hook, ...encodePush(fn, args, syncA) };
        // the tip and the fee bounds cached per entrypoint for a minute (each is a round trip, the tip several): a push is
        // then one round trip. A layout's size varies: always estimated. Refused with cached bounds: estimated again.
        const f = fees[call.entrypoint];
        const cached = fn !== "pushLayout" && f && Date.now() - f.at < 60_000;
        const go = (d) => pusher.execute([call], { nonce: line.nonce, ...d });
        let r;
        try {
          if (cached) r = await go({ tip: f.tip, resourceBounds: f.bounds });
          else {
            const tip = (await provider.getEstimateTip().catch(() => null))?.recommendedTip ?? 0n;
            const est = await pusher.estimateInvokeFee([call], { nonce: line.nonce, tip });
            const x2 = (b) => ({ max_amount: BigInt(b.max_amount) * 2n, max_price_per_unit: BigInt(b.max_price_per_unit) * 2n });
            const bounds = { l1_gas: x2(est.resourceBounds.l1_gas), l2_gas: x2(est.resourceBounds.l2_gas), l1_data_gas: x2(est.resourceBounds.l1_data_gas) };
            fees[call.entrypoint] = { tip, bounds, at: Date.now() };
            r = await go({ tip, resourceBounds: bounds });
          }
        } catch (e) {
          line.nonce = null;
          if (cached) { delete fees[call.entrypoint]; return exec(syncA); }
          throw e;
        }
        line.nonce++;
        return r.transaction_hash;
      };
      const syncA = fn === "pushPrice" && p.syncA !== false;
      // (in line behind this account's other sends)
      const mine = line.tail.then(() => exec(syncA));
      line.tail = mine.catch(() => {});
      try {
        return await mine;
      } catch (e) {
        // path A's rebuild needs inventory on both sides: without it, push for path B alone (A waits for a later push)
        if (syncA && /NoInventory/.test(String(e.message ?? e))) {
          log(`starknet ${p.hook}: NoInventory for path A: pushing with sync_a=false`);
          const again = line.tail.then(() => exec(false));
          line.tail = again.catch(() => {});
          return again;
        }
        throw e;
      }
    },
    async pause() {
      if (!guardian) return null;
      return (await guardian.execute([{ contractAddress: p.hook, entrypoint: "pause", calldata: [] }])).transaction_hash;
    },
    normHash: (h) => num.toHex(h).toLowerCase(),
    /** the hook's `rate` from Pragma's STRK/USD median: raw home quote (6 dp) per 1e18 fri, scaled 1e18 */
    /** the pusher's STRK (gas) balance */
    async balance() {
      const r = (await provider.callContract({ contractAddress: STRK, entrypoint: "balance_of", calldata: [keys.pusher.address] }, "latest")).map(BigInt);
      return r[0] + (r[1] << 128n);
    },
    /** new accepted heads over a websocket (starknet_subscribeNewHeads): `onHead` at each; returns the stop function.
     *  Fills are still read from accepted blocks only (a pre-confirmed fill can be dropped; a replay can't be undone). */
    watchHeads(url, onHead, log2 = log) {
      let ws = null, stopped = false;
      const open = () => {
        if (stopped) return;
        ws = new WebSocket(url);
        ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "starknet_subscribeNewHeads", params: {} }));
        ws.onmessage = (m) => { try { if (JSON.parse(String(m.data)).method) onHead(); } catch {} };
        ws.onerror = () => {};
        ws.onclose = () => { if (!stopped) { log2(`starknet ws ${url} closed: reconnecting`); setTimeout(open, 2000); } };
      };
      open();
      return () => { stopped = true; ws?.close(); };
    },
    async readRate(pr) {
      const r = (await provider.callContract({ contractAddress: pr?.address ?? PRAGMA_MAINNET, entrypoint: "get_data_median", calldata: ["0x0", PAIR_STRK_USD] }, "latest")).map(BigInt);
      const [price, dec, at] = r;
      if (price <= 0n || Date.now() / 1000 - Number(at) > (pr?.maxAgeS ?? 1800)) throw new Error("Pragma STRK/USD stale");
      return (price * 10n ** 24n) / 10n ** dec;
    },
  };
}
