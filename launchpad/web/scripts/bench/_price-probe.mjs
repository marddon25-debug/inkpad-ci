import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) { if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true }; if (s === "next/server") return n("next/server.js", c); return n(s, c); } });
register(new URL("../ts-esm-hook.mjs", import.meta.url));
const { freshQuote } = await import("../../lib/server/account/livePrice.ts");
const toks = process.argv.slice(2);
for (const t of toks) { const s = Date.now(); const q = await freshQuote("arc-mainnet", t, 0).catch((e) => ({ err: e.message })); console.log(t.slice(0, 10), JSON.stringify(q && { p: q.priceUsd, m: Math.round(q.mcapUsd || 0), src: q.source, sym: q.symbol, err: q.err }), Date.now() - s, "ms"); }
process.exit(0);
