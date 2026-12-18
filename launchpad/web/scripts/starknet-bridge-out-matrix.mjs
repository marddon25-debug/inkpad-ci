// Opt-in (live keyless APIs):  node --conditions=react-server scripts/starknet-bridge-out-matrix.mjs [NETWORK,...]
// Plans sending ~$25 out of Starknet to EVERY destination network (STRK and a token Layerswap
// doesn't move, swapped on AVNU in the same transaction), and builds one transaction per
// route kind to check its shape. Nothing is signed or sent.
import { register } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
delete process.env.KV_REST_API_URL;
const O = await import(`${WEB}/lib/server/starknet/bridgeOut.ts`);
const SN = "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d";
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const XSTRK = "0x028d709c875c0ceac3dce7065bec5328186dc89fe254527084d1689910954b0a";
const DEST = { evm: "0x000000000000000000000000000000000000dEaD", solana: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", tron: "TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE", bitcoin: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", ton: "UQBvW8Z5huBkMJYdnfAEM5JqTNkuWX3diqYENkWsIL0XggGG" };
const only = process.argv[2] ? process.argv[2].split(",") : null;
const nets = await O.outNetworks();
const lines = [];
let ok = 0, fail = 0, built = 0;
for (const n of nets.filter((x) => !only || only.includes(x.name))) {
  const dest = n.tokens.find((t) => t.symbol === "USDC") ?? n.tokens.find((t) => /^USD/.test(t.symbol)) ?? n.tokens[0];
  for (const [label, token, amount] of [["STRK", STRK, "240"], ["xSTRK", XSTRK, "200"]]) {
    const req = { token, amount, network: n.name, destToken: dest.symbol, destAddress: DEST[n.type] ?? "", starknetAddress: SN };
    try {
      const r = await O.planOut(req);
      const b = r.routes[0];
      let shape = "";
      if (!built || (label === "xSTRK" && built < 2)) {
        const c = await O.createOut({ ...req, via: b.bridgeToken });
        shape = ` | tx: ${c.calls.map((x) => x.entry_point).join(",")}`;
        built++;
      }
      lines.push(`OK   ${n.name} ${amount} ${label} -> ${b.receive.toFixed(4)} ${b.receiveSymbol} via ${b.via}${b.swap ? ` (${b.swap.sellSymbol}->${b.swap.buySymbol})` : ""} fee $${b.feeUsd.toFixed(2)}${shape}`);
      ok++;
    } catch (e) {
      lines.push(`FAIL ${n.name} ${amount} ${label} -> ${dest.symbol}: ${e.message}`);
      fail++;
    }
  }
}
console.log(lines.join("\n"));
console.log(`\n${nets.length} networks, ${ok} ok, ${fail} failed`);
