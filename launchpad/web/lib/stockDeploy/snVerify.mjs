// STARKPad stock route B: the READ-ONLY Starknet verification (and its Robinhood counterpart) of
// contracts/script/stockroute/sn-verify-routeb.mjs, moved here verbatim on 2026-12-11 so the CLI and the owner's web
// deploy console (/owner/stocks-deploy) run the same checks. Reads are injected; nothing here touches the network.
//
// io = {
//   classAt(a)            -> class hash (hex string), "0x0" when nothing is deployed
//   call(to, fn, cd = []) -> Starknet call result (array of felts); THROWS on an RPC error
//   rh: { routeIsm(), routeOf(token), backing(token), routerSn(router), routerOwner(router), routerIsm(router) }
//         Robinhood reads; each may throw (wrapped like the CLI: an unreadable value is a FAIL, not a crash)
// }
// `emit({ ok, what, extra })` gets one entry per line: ok true/false for a check, ok null for a note.
// opts.head (default true): also check SnRhIsm and ZeroFeeHook. opts.tickers: only these S- tokens (default all).
// Returns true when every check passed (ALL GREEN).
export const CLS = {
  messageIdMultisig: "0x46d251c80927a20d2967b0b6923ee642355c8f596ce8f9e62e910d8b972a639",
  synthetic: "0x030e4a76333c45038320b6dcd0e2327eec72983de6e16513152d97277290dc7d",
  protocolFee: "0x581b6e9286bdf7d09e9fe31ead26d567ae08740641baac61133fad117738318",
};
export const MAILBOX = "0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8";
export const DEFAULT_HOOK = "0x03de4fa3b415b90bd11749f6c0e5fc610a02db2ff903182c446c965975988869";
export const RH_VALIDATORS = ["0x4f977A59fDc2D9e39f6D780A84D5b4aDD1495a36", "0xa2adc5fb1ecdbb65a4ffdc92a6fb6210a5181eee", "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03", "0xc9ec22da8648563a42882dfe3dcfc004e2d1e842"];
export const SN_DOMAIN = 358974494;

const n = (x) => BigInt(x);
const u256 = (r, i = 0) => n(r[i]) + (n(r[i + 1]) << 128n);
const hexBytes = (h) => { const out = []; for (let i = 0; i < h.length; i += 2) out.push(parseInt(h.slice(i, i + 2), 16)); return out; };
const utf8 = (h) => new TextDecoder().decode(new Uint8Array(hexBytes(h)));
/** Cairo ByteArray from a call result (the CLI's `ba`, without Node's Buffer so it also runs in the browser). */
export const ba = (r) => { const k = Number(r[0]); let s = ""; for (let i = 0; i < k; i++) s += utf8(n(r[1 + i]).toString(16).padStart(62, "0")); const pl = Number(r[2 + k]); if (pl) s += utf8(n(r[1 + k]).toString(16).padStart(pl * 2, "0")); return s; };
const lower = (a) => String(a).toLowerCase();

export async function snVerify(plan, io, emit, opts = {}) {
  let all = true;
  const ok = (cond, what, extra = "") => { emit({ ok: !!cond, what, extra }); all = all && !!cond; };
  const safe = async (f, d = null) => { try { return await f(); } catch (e) { return d; } };
  const { classAt, call, rh } = io;
  const head = opts.head ?? true;
  const ism = plan.snRhIsm;

  if (head) {
    // SnRhIsm
    ok(n(await classAt(ism)) === n(CLS.messageIdMultisig), "SnRhIsm class = Hyperlane message-id multisig (declared)", ism);
    const vals = await safe(() => call(ism, "get_validators"), []);
    ok(vals.length === 5 && Number(vals[0]) === 4 && RH_VALIDATORS.every((v, k) => n(vals[1 + k]) === n(v)), "SnRhIsm validators = Mitosis, Enigma, Abacus Works, Luganodes (this order)");
    ok(Number((await safe(() => call(ism, "get_threshold"), ["0"]))[0]) === 3, "SnRhIsm threshold 3");
    ok(n((await safe(() => call(ism, "owner"), ["0x1"]))[0]) === 0n, "SnRhIsm owner renounced");
    // ZeroFeeHook
    const zh = plan.zeroFeeHook;
    ok(n(await classAt(zh)) === n(CLS.protocolFee), "ZeroFeeHook class = Hyperlane protocol-fee hook (declared)", zh);
    ok(u256(await safe(() => call(zh, "get_protocol_fee"), ["1", "0"])) === 0n && u256(await safe(() => call(zh, "get_max_protocol_fee"), ["1", "0"])) === 0n, "ZeroFeeHook fee 0, max 0 (can never charge)");
    ok(n((await safe(() => call(zh, "owner"), ["0x1"]))[0]) === 0n, "ZeroFeeHook owner renounced");
  }

  const routeIsm = await safe(() => rh.routeIsm());
  for (const it of plan.items.filter((x) => x.ticker && (!opts.tickers || opts.tickers.has(x.ticker)))) {
    const a = it.address;
    const t = `S-${it.ticker}`;
    if (n(await classAt(a)) === 0n) { ok(false, `${t} deployed`, a); continue; }
    ok(n(await classAt(a)) === n(CLS.synthetic), `${t} class = Hyperlane synthetic`);
    ok(n((await call(a, "owner"))[0]) === 0n, `${t} owner renounced (no upgrade / set_hook / set_ism possible)`);
    ok(n((await call(a, "interchain_security_module"))[0]) === n(ism), `${t} ISM = SnRhIsm`);
    ok(n((await call(a, "get_hook"))[0]) === n(DEFAULT_HOOK) && n((await call(a, "mailbox"))[0]) === n(MAILBOX), `${t} hook = default protocol-fee hook, mailbox = Hyperlane's`);
    const name = ba(await call(a, "name")), sym = ba(await call(a, "symbol")), dec = Number((await call(a, "decimals"))[0]);
    ok(sym === t && name === it.what.split(" / ")[0] && dec === (it.ticker === "USDG" ? 6 : 18), `${t} name/symbol/decimals`, `${name} / ${sym} / ${dec}`);
    const doms = await call(a, "domains");
    ok(Number(doms[0]) === 1 && Number(doms[1]) === 4663, `${t} enrolled ONLY Robinhood (4663)`, doms.join(","));
    ok(u256(await call(a, "routers", [4663])) === n(it.router), `${t} router = predicted Robinhood collateral ${it.router}`);
    ok(u256(await call(a, "destination_gas", [4663])) === 250000n, `${t} destination gas 250,000`);
    const supply = u256(await call(a, "total_supply"));
    const r = await safe(() => rh.routeOf(it.token));
    if (!r || n(r) === 0n) { emit({ ok: null, what: `(no Robinhood route yet for ${it.ticker}; supply ${supply})`, extra: "" }); continue; }
    ok(lower(r) === lower(it.router), `${t} Robinhood routeOf(token) = the enrolled router`);
    const back = await safe(() => rh.routerSn(it.router));
    ok(back && n(back) === n(a), `${t} Robinhood router enrolled this S- token for Starknet`);
    const rOwner = await safe(() => rh.routerOwner(it.router));
    const rIsm = await safe(() => rh.routerIsm(it.router));
    ok(rOwner && n(rOwner) === 0n && rIsm && routeIsm && lower(rIsm) === lower(routeIsm), `${t} Robinhood router renounced, ISM = SStockGuardIsm`);
    const backing = await safe(() => rh.backing(it.token));
    ok(backing !== null && backing >= supply, `${t} I7 backing on Robinhood >= S- supply on Starknet`, `backing ${backing} supply ${supply}`);
  }
  return all;
}

/** One emitted entry as the CLI prints it. */
export const snVerifyLine = (e) => (e.ok === null ? `  ${e.what}` : `${e.ok ? "  ok  " : "  FAIL"} ${e.what}${e.extra ? `  (${e.extra})` : ""}`);
