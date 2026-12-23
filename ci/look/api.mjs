// api.mjs <site>: the server addresses INK's pages use, asked one after another, read only: status, time, and what is in them
const H = process.argv[2] + "/launchpad/api";
const T = ["0x99C7A1C652Ee73379b0292318603de5636187743", "0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4", "0xd4F06E0bba99C5a8BE3FC1019Ac416507DD9759E", "0x432736FBDe322595F8CbafA9ec4947Ad96611D1B"].map((a) => a.toLowerCase());
const ask = async (p) => { const t = Date.now(); try { const r = await fetch(H + p, { signal: AbortSignal.timeout(45_000), headers: { "user-agent": "Mozilla/5.0 (site check)" } }), x = await r.text(); let j = null; try { j = JSON.parse(x); } catch {} return { s: r.status, ms: Date.now() - t, n: x.length, j, x, c: r.headers.get("x-vercel-cache") || "-", type: r.headers.get("content-type") }; } catch (e) { return { s: 0, ms: Date.now() - t, n: 0, j: null, x: String(e), c: "-" }; } };
const cut = (v, n = 900) => { const s = JSON.stringify(v) ?? "nothing"; return s.length > n ? `${s.slice(0, n)}...` : s; };
const line = (p, r, say) => console.log(`${String(r.s).padStart(3)} ${String(r.ms).padStart(6)} ms ${r.c.padEnd(5)} ${String(r.n).padStart(8)} B  ${p}  ${say ?? ""}`);
const rounds = Number(process.argv[3] || 3);
for (let go = 1; go <= rounds; go++) {
  console.log(`-- round ${go} at ${new Date().toISOString().slice(11, 19)}`);
  const b = await ask("/ink-board"); line("/ink-board", b, cut(b.j?.stats));
  const l = await ask("/tokens?chain=ink-mainnet"); line("/tokens", l, cut(Array.isArray(l.j?.tokens) ? l.j.tokens.map((t) => [t.symbol, t.mcapUsd && Math.round(t.mcapUsd)]) : l.j));
  const k = await ask("/ink-market"); line("/ink-market", k, cut(k.j && { keys: Object.keys(k.j).slice(0, 8), tokens: (k.j.tokens ?? k.j.rows ?? []).length, at: k.j.at }, 300));
  const f = await ask("/ink-market/search?q=kraken"); line("/ink-market/search", f, cut(f.j, 260));
  for (const t of go === 1 ? T : T.slice(0, 2)) {
    const m = await ask(`/token/${t}/market?chain=ink-mainnet`); line(`/token/${t.slice(0, 6)}/market`, m, cut(m.j));
    const c = await ask(`/token/${t}/candles?chain=ink-mainnet&tf=3600`); line(`/token/${t.slice(0, 6)}/candles`, c, cut(Array.isArray(c.j?.candles) ? { candles: c.j.candles.length, last: c.j.candles.at(-1) } : c.j, 260));
    const d = await ask(`/token/${t}/trades?chain=ink-mainnet`); line(`/token/${t.slice(0, 6)}/trades`, d, cut(Array.isArray(d.j?.trades) ? { trades: d.j.trades.length, newest: d.j.trades[0] } : d.j, 420));
    const u = await ask(`/ink-token/${t}/launched`); line(`/ink-token/${t.slice(0, 6)}/launched`, u, cut(u.j));
    const g = await ask(`/ink-token/${t}/logo`); line(`/ink-token/${t.slice(0, 6)}/logo`, g, g.type);
  }
  const w = await ask("/wallet?address=0xa6274c9b22C127143B201294EDdc51C344444444&chain=ink-mainnet"); line("/wallet", w, cut(w.j, 300));
  if (go < rounds) await new Promise((r) => setTimeout(r, 6000));
}
