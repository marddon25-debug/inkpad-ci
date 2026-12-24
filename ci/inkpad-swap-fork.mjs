// Buys and sells through the site's own trade engine (lib/inkpad/swap) on a fork of Ink: the bytes it encodes, sent for real by
// a test account of the fork's node. What arrives must be what the one question said, the site's fee must reach its wallet, a
// floor that is not met must turn the trade back, and a sale must need only the steps the engine names.
// usage: INK_FORK_RPC=http://127.0.0.1:8641 node --experimental-strip-types ci/inkpad-swap-fork.mjs   (from the repo's root)
import fs from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
const APP = new URL("../launchpad/web/", import.meta.url), RPC = process.env.INK_FORK_RPC || "http://127.0.0.1:8641";
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(RPC)) throw new Error("only on a fork on this machine");
register(new URL("scripts/ts-esm-hook.mjs", APP));
const R = await import(new URL("lib/inkpad/swap/route.ts", APP)), M = await import(new URL("lib/inkpad/swap/sim.ts", APP)), C = await import(new URL("lib/inkpad/swap/receipt.ts", APP)), T = await import(new URL("lib/inkpad/swap/tried.ts", APP));
const { UNI_ROUTER: UNI } = await import(new URL("lib/inkpad/oneStep.ts", APP));
const E = 10n ** 18n, FEE = { bps: 30, recipient: "0xa6274c9b22C127143B201294EDdc51C344444444" };
let id = 1, pass = 0, fail = 0;
const ask = async (method, params) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }) }), j = await r.json();
  if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data });
  return j.result;
};
const ok = (yes, what) => { yes ? pass++ : fail++; console.log(`${yes ? "PASS" : "FAIL"} ${what}`); return yes; };
const hex = (n) => `0x${BigInt(n).toString(16)}`, word = (a) => a.slice(2).toLowerCase().padStart(64, "0"), eth = (n) => (Number(n) / 1e18).toFixed(7);
const has = async (coin, who) => BigInt(await ask("eth_call", [{ to: coin, data: `0x70a08231${word(who)}` }, "latest"]));
const purse = async (who) => BigInt(await ask("eth_getBalance", [who, "latest"]));
const receipt = async (hash) => { for (let i = 0; i < 600; i++) { const r = await ask("eth_getTransactionReceipt", [hash]); if (r) return r; await new Promise((y) => setTimeout(y, 100)); } throw new Error("no receipt"); };
const send = async (who, c, gas) => receipt(await ask("eth_sendTransaction", [{ from: who, to: c.to, data: c.data, value: hex(c.value), gas: hex(gas ?? 400_000n) }]));
const quote = async (route, side, amount, who) => { const q = M.ask({ route, side, amount, who, fee: FEE }); return q.read(await ask("eth_simulateV1", q.params)); };
/** what the network took: the gas, and the chain's fee for storing the transaction on Ethereum */
const toll = (r) => BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice) + BigInt(r.l1Fee ?? 0) + BigInt(r.operatorFee ?? 0);
/** what Uniswap's router itself holds of a way's coins: a trade must leave nothing there, for anybody may take it */
const inRouter = async (route) => { const coins = [...new Set(R.legsOf(route, "buy").flatMap((l) => [l.from, l.to]).map((c) => c.toLowerCase()))].filter((c) => !/^0x0+$/.test(c)); return (await Promise.all([purse(UNI), has(R.WETH, UNI), ...coins.map((c) => has(c, UNI))])).join(" "); };
const near = (a, b, bps = 20n) => { const d = a > b ? a - b : b - a; return d * 10_000n <= (b > 0n ? b : -b) * bps; };

const [me] = await ask("eth_accounts", []);
// On the real chain somebody has attached a program to every public test wallet that sends on whatever arrives (EIP-7702).
// First the engine has to notice: a sale that would leave nothing in such a wallet is refused. Then the fork clears it.
const swept = (await ask("eth_getCode", [me, "latest"])).startsWith("0xef0100");
console.log("node", await ask("web3_clientVersion", []), "block", Number(await ask("eth_blockNumber", [])), "wallet", me);
if (swept) {
  const own = JSON.parse(fs.readFileSync(new URL("inkpad-swap-ways.json", import.meta.url), "utf8")).find((r) => r.own && r.route.via === "uni").route;
  const b = await quote(own, "buy", E / 100n, me), r = await send(me, R.callOf(own, { side: "buy", amount: E / 100n, minOut: 1n, fee: FEE, deadline: BigInt(b.chainNow + 1_200), who: me }), b.gas);
  let why = ""; try { await quote(own, "sell", (await has(own.token, me)) / 2n, me); } catch (e) { why = e.why ?? e.message; }
  ok(r.status === "0x1" && why === "nothing", `a wallet with a sweeper attached: its sale is refused before it is signed (${why || "it was not"})`);
}
await ask("anvil_setCode", [me, "0x"]);
await ask("anvil_setBalance", [me, hex(1_000n * E)]);
const rows = JSON.parse(fs.readFileSync(new URL("inkpad-swap-ways.json", import.meta.url), "utf8")), kinds = new Set(), times = [];
for (const { name, own, route } of rows) {
  const kind = route.via === "uni" ? `${route.hops.map((h) => `v${h.v}`).join("+")}` : route.via, spend = E / 100n;
  let b;
  try { const t = performance.now(); b = await quote(route, "buy", spend, me); times.push(performance.now() - t); }
  catch (e) { if (own) ok(false, `${name}: no price: ${e.why ?? ""} ${e.message}`); else console.log(`SKIP ${name}: ${e.why ?? ""} ${e.code ?? ""} ${e.message.slice(0, 120)}`); continue; }
  try {
    const wasThere = route.via === "uni" ? await inRouter(route) : "";
    // ---- buy
    const now = BigInt(b.chainNow + 1_200), feeBefore = [await purse(FEE.recipient), await has(R.WETH, FEE.recipient)], before = await has(route.token, me), wethBefore = await has(R.WETH, me), ethBefore = (await purse(me)) + wethBefore; // (a curve takes the wrapped ETH the wallet has first)
    const steps = R.preludes(route, "buy", spend, b.stands, b.chainNow);
    let paid = 0n;
    for (const p of steps) { const r = await send(me, p, 80_000n); paid += toll(r); if (r.status !== "0x1") throw new Error(`${p.step} was turned back`); }
    const call = R.callOf(route, { side: "buy", amount: spend, minOut: (b.out * 99n) / 100n, fee: R.feeOn(route, FEE), deadline: now, who: me });
    const r = await send(me, call, b.gas), got = (await has(route.token, me)) - before;
    paid += toll(r);
    if (!ok(r.status === "0x1" && near(got, b.out), `${name} (${kind}): bought for 0.01 ETH in ${steps.length + 1} step(s), ${got} arrived, ${b.out} were quoted`)) continue;
    kinds.add(kind);
    ok(C.moved({ logs: r.logs }, route.token, me).got === got, `${name}: the receipt tells the same amount as the wallet`);
    const over = ethBefore - (await purse(me)) - (await has(R.WETH, me)) - paid - spend;
    ok(over === 0n, `${name}: the wallet paid 0.01 ETH and the network's fee, nothing else${over ? ` (${over} wei more; ${Object.keys(r).filter((k) => /l1|fee|operator/i.test(k)).map((k) => `${k} ${r[k]}`).join(", ")})` : ""}`);
    const cut = (await purse(FEE.recipient)) - feeBefore[0] + (await has(R.WETH, FEE.recipient)) - feeBefore[1], due = route.via === "v2" ? 0n : (spend * 30n) / 10_000n;
    ok(own ? cut >= due : cut === due, `${name}: the site's fee is ${eth(cut)} ETH (0.3% is ${eth(due)})`);
    // (only a curve of this site and the hook of its own pools still pay in ETH's token form)
    const plain = route.via !== "curve", tokenForm = async () => [await has(R.WETH, me), await has(R.WETH, FEE.recipient)], formWas = [wethBefore, feeBefore[1]];
    ok(BigInt(r.gasUsed) < b.gas, `${name}: ${Number(BigInt(r.gasUsed))} gas used of ${b.gas} given`);
    // ---- a floor nobody can meet turns it back
    const no = R.callOf(route, { side: "buy", amount: spend, minOut: b.out * 2n, fee: R.feeOn(route, FEE), deadline: now, who: me });
    if (route.via === "curve") for (const p of R.preludes(route, "buy", spend, { token: 0n, router: 0n, until: 0, weth: 0n }, b.chainNow)) await send(me, p, 80_000n);
    const held = await has(route.token, me);
    await ask("anvil_mine", ["0x1"]); // (some tokens take no second trade in the block of the first)
    let said = ""; try { await ask("eth_call", [{ from: me, to: no.to, data: no.data, value: hex(no.value) }, "latest"]); } catch (e) { said = `${typeof e.data === "string" ? e.data : JSON.stringify(e.data ?? "")} ${e.message}`; }
    const back = await send(me, no, b.gas);
    ok(back.status === "0x0" && (await has(route.token, me)) === held && M.refusal(said, true).why === "slipped", `${name}: a floor that is not met turns the buy back, and the reason is "the price moved" (${M.refusal(said, true).why})`);
    // ---- sell half
    const half = got / 2n, s = await quote(route, "sell", half, me), ahead = R.preludes(route, "sell", half, s.stands, s.chainNow);
    for (const p of ahead) { const x = await send(me, p, 120_000n); if (x.status !== "0x1") throw new Error(`the sale's ${p.step} was turned back`); }
    const again = await quote(route, "sell", half, me);
    ok(R.preludes(route, "sell", half, again.stands, again.chainNow).length === 0 && ahead.length <= (route.permit2 ? 2 : 1), `${name}: after ${ahead.length} step(s) a sale needs nothing more`);
    const paysWeth = route.via === "curve", from = [await purse(me), await has(R.WETH, me)], feeFrom = await purse(FEE.recipient);
    const x = await send(me, R.callOf(route, { side: "sell", amount: half, minOut: (again.out * 99n) / 100n, fee: R.feeOn(route, FEE), deadline: now, who: me }), again.gas);
    const gas = toll(x), came = paysWeth ? (await has(R.WETH, me)) - from[1] : (await purse(me)) - from[0] + gas;
    ok(x.status === "0x1" && near(came, again.out), `${name}: sold half for ${eth(came)} ETH, ${eth(again.out)} were quoted (impact ${again.impactBps}, fees ${again.feesBps} hundredths of a percent)`);
    if (route.via === "uni") {
      ok((await inRouter(route)) === wasThere, `${name}: nothing of it stays in Uniswap's router`);
      const cutS = (await purse(FEE.recipient)) - feeFrom, dueS = ((came + cutS) * 30n) / 10_000n;
      ok(cutS === dueS, `${name}: the site's fee of the sale arrives as ETH, to the last unit (${cutS} wei of ${dueS})`);
    }
    if (plain) { const now2 = await tokenForm(); ok(now2[0] === formWas[0] && (own || now2[1] === formWas[1]), `${name}: a buy and a sale leave no wrapped ETH with the wallet${own ? "" : " or with the site"}`); }
    // ---- the test trade a page plays before its box opens: a buy, and the sale of it some blocks later (played for tokens
    // launched elsewhere only: never for a curve of this site, which pays its sales in wrapped ETH)
    if (route.via === "curve") continue;
    const trial = await T.tryOut(ask, route, spend, FEE);
    ok(trial.buys && trial.back > 0.02, `${name}: the test trade buys, and its sale brings back ${trial.back === null ? "nothing" : `${(trial.back * 100).toFixed(1)}%`}${trial.no ? ` (${trial.no})` : ""}`);
  } catch (e) { ok(false, `${name}: ${e.name} ${e.why ?? ""} ${e.message.slice(0, 200)}`); }
}
// ---- far more than a pool can take: a v3 pool stops where its money ends, and what it did not take has to come back (at the
// end: such a buy empties the pool)
for (const { name, route } of rows.filter((x) => x.route.via === "uni" && x.route.hops.some((h) => h.v === 3))) {
  try {
    const q = await quote(route, "buy", 20n * E, me), was = await inRouter(route);
    const r = await send(me, R.callOf(route, { side: "buy", amount: 20n * E, minOut: (q.out * 99n) / 100n, fee: R.feeOn(route, FEE), deadline: BigInt(q.chainNow + 1_200), who: me }), q.gas), is = await inRouter(route);
    ok(r.status === "0x1" && is === was, `${name}: 20 ETH at once went ${r.status === "0x1" ? "through" : "back"}, and ${is === was ? "nothing of it stays" : `something stays (${was} before, ${is} after)`} in Uniswap's router`);
  } catch (e) { console.log(`NOTE ${name}: 20 ETH at once: ${e.why ?? ""} ${e.message.slice(0, 120)}`); }
}
times.sort((a, b) => a - b);
console.log(`one question took ${Math.round(times[times.length >> 1])} ms (the middle of ${times.length})`);
ok(kinds.size >= 4, `kinds of ways that were traded: ${[...kinds].join(", ")}`);
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
