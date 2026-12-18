"use client";
import { curvePoints, milestones, PUMP_GRADUATION_USD, type CurveInput } from "@/lib/starknet/curve";
import { fmtUsdCompact } from "@/lib/format";

/** STARKPad's mark. */
export function StarkpadMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 1024 1024" aria-hidden>
      <rect width="1024" height="1024" rx="200" fill="#070727" />
      <path d="M257 551H380L586 345H495L591 248H776V433L679 530V438L441 675H257Z" fill="#FAFAFA" />
      <path d="M257 718H521L635 604H767L574 798H257Z" fill="#EC796B" />
    </svg>
  );
}

/** The Starknet network's own logo (identifies the chain in pickers). */
import { STARKNET_LOGO } from "@/lib/starknet/logos";
import { ChainLogo } from "@/components/ChainLogo";
export { STARKNET_LOGO };
export function StarknetMark({ size = 20 }: { size?: number }) {
  return <ChainLogo bare chainKey="starknet" label="Starknet" src={STARKNET_LOGO} size={size} />;
}

/**
 * The launch's price path: market cap against net buying, with the milestones marked. Pure
 * math from the pool's closed form (lib/starknet/curve.ts), so it is exact for the real pool.
 */
export function CurveChart({ c }: { c: CurveInput }) {
  const ms = milestones(c);
  const maxBuys = Math.max(ms[ms.length - 1]?.buysUsd ?? c.startMcapUsd, c.startMcapUsd) * 1.08;
  const pts = curvePoints(c, maxBuys);
  const W = 360, H = 170, P = { l: 6, r: 6, t: 10, b: 18 };
  const maxM = pts[pts.length - 1].mcapUsd;
  const x = (q: number) => P.l + (q / maxBuys) * (W - P.l - P.r);
  // log scale on market cap reads the whole path, from the first $1K to the last $1M.
  const ly = (m: number) => Math.log10(Math.max(m, 1));
  const y = (m: number) => H - P.b - ((ly(m) - ly(c.startMcapUsd)) / (ly(maxM) - ly(c.startMcapUsd) || 1)) * (H - P.t - P.b);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(p.buysUsd).toFixed(1)},${y(p.mcapUsd).toFixed(1)}`).join("");
  const area = `${line}L${x(maxBuys)},${H - P.b}L${x(0)},${H - P.b}Z`;
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Market cap against buying">
        <defs>
          <linearGradient id="sn-area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#EC796B" stopOpacity=".35" />
            <stop offset="1" stopColor="#EC796B" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1={P.l} x2={W - P.r} y1={P.t + f * (H - P.t - P.b)} y2={P.t + f * (H - P.t - P.b)} stroke="currentColor" strokeOpacity=".07" />
        ))}
        <path d={area} fill="url(#sn-area)" />
        <path d={line} fill="none" stroke="#EC796B" strokeWidth="2" strokeLinejoin="round" />
        {ms.map((m) => (
          <g key={m.mcapUsd}>
            <circle cx={x(m.buysUsd)} cy={y(m.mcapUsd)} r="3.5" fill="#070727" stroke="#EC796B" strokeWidth="1.5" />
            {/* near the left edge the label goes right of its point (it was cut to "0K") */}
            <text x={x(m.buysUsd) < P.l + 48 ? x(m.buysUsd) + 7 : Math.min(x(m.buysUsd) - 6, W - 60)} y={y(m.mcapUsd) - 7} fontSize="9.5" fill="currentColor" fillOpacity=".75" textAnchor={x(m.buysUsd) < P.l + 48 ? "start" : "end"}>
              {fmtUsdCompact(m.mcapUsd)}
            </text>
          </g>
        ))}
        <circle cx={x(0)} cy={y(c.startMcapUsd)} r="3.5" fill="#EC796B" />
        <text x={P.l} y={H - 4} fontSize="9" fill="currentColor" fillOpacity=".5">$0 bought</text>
        <text x={W - P.r} y={H - 4} fontSize="9" fill="currentColor" fillOpacity=".5" textAnchor="end">{fmtUsdCompact(maxBuys)}</text>
      </svg>
      <ul className="mt-2 grid grid-cols-2 gap-1.5 text-[11px]">
        {ms.map((m) => (
          <li key={m.mcapUsd} className="rounded-lg border border-white/[0.07] px-2.5 py-1.5">
            <span className="block font-semibold text-fg">{fmtUsdCompact(m.mcapUsd)} cap{m.mcapUsd === PUMP_GRADUATION_USD && <span className="ml-1 font-normal text-[#EC796B]">pump.fun graduation</span>}</span>
            <span className="num text-mut">after {fmtUsdCompact(m.buysUsd)} of buys · {(m.sold * 100).toFixed(0)}% sold</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
