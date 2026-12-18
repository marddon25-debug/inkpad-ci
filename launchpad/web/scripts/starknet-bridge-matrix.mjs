// Opt-in (not in npm test; live keyless APIs):  node --conditions=react-server scripts/starknet-bridge-matrix.mjs [CHAIN_KEY,...]
// Plans a ~$25 bridge from EVERY source chain (its default token and its native coin) into
// USDC and STRK on Starknet, and prints which routes come back. Nothing is signed or sent.
import { register } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
delete process.env.KV_REST_API_URL;
const R = await import(`${WEB}/lib/server/starknet/router.ts`);
const SN = "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d";
const only = process.argv[2] ? process.argv[2].split(",") : null;
const { list } = await R.sourceChains();
const sn = await R.starknetTokens();
const targets = [sn.find((t) => t.symbol === "USDC"), sn.find((t) => t.symbol === "STRK")];
let ok = 0, fail = 0;
const lines = [];
// One chain at a time, like users do (the keyless routers throttle bursts).
for (const c of list.filter((c) => !only || only.includes(c.key))) await (async () => {
  let toks;
  try { toks = await R.chainTokens(c.key); } catch (e) { lines.push(`FAIL ${c.key} tokens: ${e.message}`); fail++; return; }
  if (!toks.length) { lines.push(`FAIL ${c.key} tokens: empty`); fail++; return; }
  const def = toks.find((t) => t.symbol === "USDT") ?? toks.find((t) => /^USD/.test(t.symbol)) ?? toks[0];
  const nat = toks.find((t) => /^0x0{40}$/.test(t.address) || t.address === "11111111111111111111111111111111");
  for (const tok of [def, nat].filter((x, k, a) => x && a.indexOf(x) === k)) {
    const amt = tok.priceUsd > 0 ? String(+(25 / tok.priceUsd).toPrecision(4)) : "25";
    for (const target of targets) {
      try {
        const r = await R.planRoutes({ from: c.key, token: c.kind === "deposit" ? tok.symbol : tok.address, amount: amt, to: target.address, starknetAddress: SN, refuel: true });
        const b = r.routes[0];
        lines.push(`OK   ${c.key} ${amt} ${tok.symbol} -> ${target.symbol}: ${r.routes.length} routes, best ${(Number(b.receive) / 10 ** b.receiveDecimals).toFixed(4)} [${b.legs.map((l) => (l.kind === "src" ? l.provider : l.kind)).join("+")}] fee $${b.feeUsd.toFixed(2)}`);
        ok++;
      } catch (e) {
        lines.push(`FAIL ${c.key} ${amt} ${tok?.symbol} -> ${target?.symbol}: ${e?.message} ${e?.message ? "" : e}`); if (!e?.status) lines.push(String(e?.stack).split("\n").slice(0, 3).join(" / "));
        fail++;
      }
    }
  }
})();
console.log(lines.sort().join("\n"));
console.log(`\n${list.length} chains, ${ok} ok, ${fail} failed`);
