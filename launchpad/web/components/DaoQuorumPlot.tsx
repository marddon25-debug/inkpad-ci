"use client";
import clsx from "clsx";
import type { ProposalKind, ProposalView } from "@/lib/client/dao";

/**
 * The dual quorum, drawn as a PLANE instead of two bars.
 *
 * Two bars answer "how far along each axis" and throw away the only question a holder
 * actually has: which way does this have to travel. A supply-by-holders plane keeps both
 * numbers exact AND shows the shape of the turnout - a whale-heavy vote sits low and far
 * right, a crowd-heavy one sits high and far left, and the arrow to the pass region is the
 * distance still to cover on both axes at once.
 *
 * Colour here is SEMANTIC only (passing / short / failed). The chain accent recolours the
 * whole app, so a plot painted in it would say "accent" where it has to say "passing".
 */
export const TONE = { up: "#14f195", warn: "#ffb020", down: "#ff5f6d", mut: "#828b9e" } as const;
export type Tone = keyof typeof TONE;

const MONO = "var(--font-mono)";
const GRID = "rgba(255,255,255,0.055)";
const AXIS = "rgba(255,255,255,0.16)";

/** Share of supply, in the fewest digits that stay honest. */
export function fmtPct(bps: number): string {
  const v = bps / 100;
  if (v >= 10) return `${Math.round(v)}%`;
  if (v >= 1) return `${Math.round(v * 10) / 10}%`;
  return `${v.toFixed(2)}%`;
}

export interface QuorumState {
  supplyOk: boolean;
  holdersOk: boolean;
  /** Choice 0 - the approval slot - uniquely ahead, with something in the box. */
  leadOk: boolean;
  barsOk: boolean;
  wouldPass: boolean;
  leader: number;
  tone: Tone;
  hex: string;
}

/** Mirrors missedAxes() in lib/server/dao.ts. The server decides; this only renders. */
export function quorumState(p: ProposalView): QuorumState {
  const supplyOk = p.reqQuorumBps <= 0 || p.quorumBps >= p.reqQuorumBps;
  const holdersOk = p.reqHolders <= 0 || p.countedVoters >= p.reqHolders;
  let top = 0n;
  let leader = 0;
  p.totals.forEach((t, i) => {
    const w = BigInt(t || "0");
    if (w > top) {
      top = w;
      leader = i;
    }
  });
  const ties = p.totals.filter((t) => BigInt(t || "0") === top).length;
  const leadOk = top > 0n && BigInt(p.totals[0] || "0") === top && ties === 1;
  const barsOk = supplyOk && holdersOk;
  const wouldPass = barsOk && leadOk;
  const closed = p.status === "closed";
  const tone: Tone = closed ? (p.didPass ? "up" : "down") : wouldPass ? "up" : "warn";
  return { supplyOk, holdersOk, leadOk, barsOk, wouldPass, leader, tone, hex: TONE[tone] };
}

// ---------------------------------------------------------------------------
// One proposal, on its own axes
// ---------------------------------------------------------------------------

/**
 * Absolute axes: supply voted across, distinct counted holders up. The pass region is the
 * corner beyond BOTH bars, so "passes" is a place on the chart rather than two numbers you
 * have to combine in your head.
 */
export function QuorumPlane({ p, w = 240, h = 180, className }: { p: ProposalView; w?: number; h?: number; className?: string }) {
  const st = quorumState(p);
  const L = 32;
  const R = 12;
  const T = 14;
  const B = 30;
  const x0 = L;
  const x1 = w - R;
  const yT = T;
  const yB = h - B;

  const reqX = Math.max(0, p.reqQuorumBps);
  const reqY = Math.max(0, p.reqHolders);
  const curX = Math.max(0, p.quorumBps);
  const curY = Math.max(0, p.countedVoters);
  const allY = Math.max(curY, p.voters); // ballots including the ones below the holder floor

  // The bar sits at ~62% of the axis, so every card's pass corner lands in the same place
  // and the cards are comparable at a glance. An overshoot stretches the axis instead.
  const xMax = Math.max(reqX > 0 ? reqX / 0.62 : 0, curX * 1.18, 100);
  const yMax = Math.max(1, Math.ceil(Math.max(reqY > 0 ? reqY / 0.62 : 0, allY * 1.18, 4)));

  const sx = (v: number) => x0 + (Math.min(v, xMax) / xMax) * (x1 - x0);
  const sy = (v: number) => yB - (Math.min(v, yMax) / yMax) * (yB - yT);

  const tx = sx(reqX);
  const ty = sy(reqY);
  const cx = sx(curX);
  const cy = sy(curY);
  const gy = sy(allY);

  // Where it still has to get to: the nearest point of the pass region.
  const ax = sx(Math.max(curX, reqX));
  const ay = sy(Math.max(curY, reqY));
  const travel = !st.barsOk;
  const dist = Math.hypot(ax - cx, ay - cy);
  const ang = Math.atan2(ay - cy, ax - cx);
  const head = 5.2;
  const open = p.status === "open";
  const arrowHex = open ? st.hex : TONE.down;

  const roomForTag = ty - yT > 18 && x1 - tx > 34;
  const label = `Supply voted ${fmtPct(curX)}${reqX > 0 ? ` of the ${fmtPct(reqX)} needed` : " (no supply bar)"}. ${curY} counted holder${curY === 1 ? "" : "s"}${reqY > 0 ? ` of the ${reqY} needed` : " (no holder bar)"}.`;

  return (
    <div className={className}>
      <svg viewBox={`0 0 ${w} ${h}`} width="100%" style={{ maxWidth: w }} className="block h-auto" role="img" aria-label={label}>
        <title>{label}</title>

        {/* faint field, so the point has something to be positioned against */}
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={`v${f}`} x1={x0 + f * (x1 - x0)} x2={x0 + f * (x1 - x0)} y1={yT} y2={yB} stroke={GRID} strokeWidth="1" />
        ))}
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={`h${f}`} x1={x0} x2={x1} y1={yB - f * (yB - yT)} y2={yB - f * (yB - yT)} stroke={GRID} strokeWidth="1" />
        ))}

        {/* the pass region: beyond BOTH bars, never either */}
        <rect x={tx} y={yT} width={Math.max(0, x1 - tx)} height={Math.max(0, ty - yT)} fill={TONE.up} opacity="0.09" />
        <rect x={tx} y={yT} width={Math.max(0, x1 - tx)} height={Math.max(0, ty - yT)} fill="none" stroke={TONE.up} strokeOpacity="0.3" strokeWidth="1" strokeDasharray="3 3" />
        {roomForTag && (
          <text x={x1 - 5} y={yT + 10} textAnchor="end" fontSize="7.5" letterSpacing="1.1" fill={TONE.up} opacity="0.8" fontFamily={MONO}>
            PASSES
          </text>
        )}

        {/* axes */}
        <line x1={x0} x2={x1} y1={yB} y2={yB} stroke={AXIS} strokeWidth="1" />
        <line x1={x0} x2={x0} y1={yT} y2={yB} stroke={AXIS} strokeWidth="1" />

        {/* where it stands, read off both axes */}
        <line x1={x0} x2={cx} y1={cy} y2={cy} stroke={st.hex} strokeOpacity="0.28" strokeWidth="1" strokeDasharray="2 3" />
        <line x1={cx} x2={cx} y1={cy} y2={yB} stroke={st.hex} strokeOpacity="0.28" strokeWidth="1" strokeDasharray="2 3" />

        {/* ballots that carry weight but buy no holder */}
        {p.dustVoters > 0 && (
          <g>
            <title>{`${p.dustVoters} ballot${p.dustVoters === 1 ? "" : "s"} below the holder floor: weight only`}</title>
            <line x1={cx} x2={cx} y1={cy} y2={gy} stroke={TONE.mut} strokeWidth="1" strokeDasharray="1 2" opacity="0.8" />
            <circle cx={cx} cy={gy} r="3.6" fill="none" stroke={TONE.mut} strokeWidth="1.2" opacity="0.85" />
          </g>
        )}

        {/* how far it still has to travel, and in which direction */}
        {travel && dist > 3 && (
          <g>
            <line x1={cx} y1={cy} x2={ax} y2={ay} stroke={arrowHex} strokeWidth="1.4" strokeDasharray="3 3" opacity="0.85" />
            {open && dist > 9 && (
              <polygon
                points={[
                  `${ax},${ay}`,
                  `${ax - head * Math.cos(ang - Math.PI / 7)},${ay - head * Math.sin(ang - Math.PI / 7)}`,
                  `${ax - head * Math.cos(ang + Math.PI / 7)},${ay - head * Math.sin(ang + Math.PI / 7)}`,
                ].join(" ")}
                fill={arrowHex}
                opacity="0.9"
              />
            )}
            {!open && <circle cx={ax} cy={ay} r="2.6" fill="none" stroke={TONE.down} strokeWidth="1.2" opacity="0.8" />}
          </g>
        )}

        {/* the bars themselves */}
        {reqX > 0 && <line x1={tx} x2={tx} y1={yT} y2={yB} stroke={TONE.up} strokeOpacity="0.45" strokeWidth="1" />}
        {reqY > 0 && <line x1={x0} x2={x1} y1={ty} y2={ty} stroke={TONE.up} strokeOpacity="0.45" strokeWidth="1" />}

        {/* now */}
        <circle cx={cx} cy={cy} r="8.5" fill={st.hex} opacity="0.16" />
        <circle cx={cx} cy={cy} r="5" fill="#0a0c12" stroke={st.hex} strokeWidth="1.7" />
        <circle cx={cx} cy={cy} r="2.1" fill={st.hex} />

        {/* ticks */}
        <text x={x0 - 5} y={yB + 3} textAnchor="end" fontSize="8" fill={TONE.mut} opacity="0.65" fontFamily={MONO}>
          0
        </text>
        <text x={x0 - 5} y={yT + 3} textAnchor="end" fontSize="8" fill={TONE.mut} opacity="0.65" fontFamily={MONO}>
          {yMax}
        </text>
        {reqY > 0 && (
          <text x={x0 - 5} y={ty + 3} textAnchor="end" fontSize="8.5" fill={TONE.up} opacity="0.9" fontFamily={MONO}>
            {reqY}
          </text>
        )}
        <text x={x1} y={yB + 11} textAnchor="end" fontSize="8" fill={TONE.mut} opacity="0.65" fontFamily={MONO}>
          {fmtPct(xMax)}
        </text>
        {reqX > 0 && (
          <text x={tx} y={yB + 11} textAnchor="middle" fontSize="8.5" fill={TONE.up} opacity="0.9" fontFamily={MONO}>
            {fmtPct(reqX)}
          </text>
        )}

        {/* axis names */}
        <text x={(x0 + x1) / 2} y={h - 3} textAnchor="middle" fontSize="8" fill={TONE.mut} opacity="0.75" letterSpacing="0.6">
          supply voted
        </text>
        <text transform={`translate(9 ${(yT + yB) / 2}) rotate(-90)`} textAnchor="middle" fontSize="8" fill={TONE.mut} opacity="0.75" letterSpacing="0.6">
          holders
        </text>
      </svg>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-mut">
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2.5 rounded-[2px]" style={{ background: TONE.up, opacity: 0.28, outline: `1px dashed ${TONE.up}66` }} /> pass region
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2 rounded-full border-[1.5px]" style={{ borderColor: st.hex }} /> now
        </span>
        {p.dustVoters > 0 && (
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full border" style={{ borderColor: TONE.mut }} /> with dust
          </span>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The whole board, on shared axes
// ---------------------------------------------------------------------------

const SHAPE: Record<ProposalKind, "dot" | "diamond" | "square"> = {
  standard: "dot",
  cto_elect: "diamond",
  cto_fees: "diamond",
  cto_dividend: "diamond",
  buyback: "square",
};

function Mark({ shape, cx, cy, r, fill, stroke, sw = 1 }: { shape: "dot" | "diamond" | "square"; cx: number; cy: number; r: number; fill: string; stroke: string; sw?: number }) {
  if (shape === "diamond") {
    return <polygon points={`${cx},${cy - r} ${cx + r},${cy} ${cx},${cy + r} ${cx - r},${cy}`} fill={fill} stroke={stroke} strokeWidth={sw} />;
  }
  if (shape === "square") {
    const s = r * 1.7;
    return <rect x={cx - s / 2} y={cy - s / 2} width={s} height={s} rx="1" fill={fill} stroke={stroke} strokeWidth={sw} />;
  }
  return <circle cx={cx} cy={cy} r={r} fill={fill} stroke={stroke} strokeWidth={sw} />;
}

/**
 * Every proposal on ONE plane. The bars differ per track (1%/3, 10%/10, 15%/15), so both
 * axes are normalised to the proposal's OWN bar: 1.0 is exactly its requirement. That makes
 * a standard vote and a buyback comparable, and the pass region is always the same corner.
 */
export function BoardPlane({
  items,
  activeId,
  onPick,
  className,
}: {
  items: ProposalView[];
  activeId?: string | null;
  onPick?: (id: string) => void;
  className?: string;
}) {
  const w = 320;
  const h = 196;
  const L = 30;
  const R = 14;
  const T = 12;
  const B = 28;
  const x0 = L;
  const x1 = w - R;
  const yT = T;
  const yB = h - B;

  // No bar on this axis (legacy rows raised before the holder axis existed) plots just PAST
  // the threshold line, never exactly on it. Sitting on the line reads as "cleared the bar"
  // to anyone scanning the plane, and there is no bar to clear.
  const prog = (cur: number, req: number) => (req <= 0 ? 1.08 : cur / req);
  const pts = items.map((p) => ({
    p,
    px: prog(p.quorumBps, p.reqQuorumBps),
    py: prog(p.countedVoters, p.reqHolders),
    st: quorumState(p),
  }));
  const max = Math.min(4, Math.max(1.35, ...pts.map((q) => Math.max(q.px, q.py) * 1.15), 1.35));

  const sx = (v: number) => x0 + (Math.min(v, max) / max) * (x1 - x0);
  const sy = (v: number) => yB - (Math.min(v, max) / max) * (yB - yT);
  const tx = sx(1);
  const ty = sy(1);

  // Stacks are information, not noise: a board where everything sits on the origin is a
  // board where nothing has voted. Count them rather than scattering them apart.
  const bucket = new Map<string, number>();
  for (const q of pts) bucket.set(`${q.px.toFixed(2)}|${q.py.toFixed(2)}`, (bucket.get(`${q.px.toFixed(2)}|${q.py.toFixed(2)}`) ?? 0) + 1);
  const drawn = new Set<string>();

  return (
    <div className={className}>
      <svg viewBox={`0 0 ${w} ${h}`} width="100%" className="block h-auto" role="img" aria-label={`${items.length} proposals plotted by supply voted and holders voted, each against its own bar.`}>
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={`v${f}`} x1={x0 + f * (x1 - x0)} x2={x0 + f * (x1 - x0)} y1={yT} y2={yB} stroke={GRID} strokeWidth="1" />
        ))}
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={`h${f}`} x1={x0} x2={x1} y1={yB - f * (yB - yT)} y2={yB - f * (yB - yT)} stroke={GRID} strokeWidth="1" />
        ))}

        <rect x={tx} y={yT} width={x1 - tx} height={ty - yT} fill={TONE.up} opacity="0.09" />
        <rect x={tx} y={yT} width={x1 - tx} height={ty - yT} fill="none" stroke={TONE.up} strokeOpacity="0.3" strokeWidth="1" strokeDasharray="3 3" />
        <text x={x1 - 5} y={yT + 10} textAnchor="end" fontSize="7.5" letterSpacing="1.1" fill={TONE.up} opacity="0.8" fontFamily={MONO}>
          PASSES
        </text>

        <line x1={x0} x2={x1} y1={yB} y2={yB} stroke={AXIS} strokeWidth="1" />
        <line x1={x0} x2={x0} y1={yT} y2={yB} stroke={AXIS} strokeWidth="1" />
        <line x1={tx} x2={tx} y1={yT} y2={yB} stroke={TONE.up} strokeOpacity="0.45" strokeWidth="1" />
        <line x1={x0} x2={x1} y1={ty} y2={ty} stroke={TONE.up} strokeOpacity="0.45" strokeWidth="1" />

        {pts.map((q) => {
          const cx = sx(q.px);
          const cy = sy(q.py);
          const active = activeId === q.p.id;
          const key = `${q.px.toFixed(2)}|${q.py.toFixed(2)}`;
          const n = bucket.get(key) ?? 1;
          const first = !drawn.has(key);
          drawn.add(key);
          return (
            <g
              key={q.p.id}
              role={onPick ? "button" : undefined}
              tabIndex={onPick ? 0 : undefined}
              onClick={onPick ? () => onPick(q.p.id) : undefined}
              onKeyDown={onPick ? (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onPick(q.p.id)) : undefined}
              style={{ cursor: onPick ? "pointer" : undefined }}
            >
              {/* "N of 0" is not a threshold, it is the absence of one. Say so, the way the
                  per-card readout already does, so the tooltip cannot imply a bar was cleared. */}
              <title>{`${q.p.symbol} - ${q.p.title}\nsupply ${fmtPct(q.p.quorumBps)} of ${q.p.reqQuorumBps > 0 ? fmtPct(q.p.reqQuorumBps) : "no bar"} · holders ${q.p.countedVoters}${q.p.reqHolders > 0 ? ` of ${q.p.reqHolders}` : " · no bar"}`}</title>
              {active && <circle cx={cx} cy={cy} r="9" fill="none" stroke={q.st.hex} strokeWidth="1.2" opacity="0.9" />}
              <Mark shape={SHAPE[q.p.kind] ?? "dot"} cx={cx} cy={cy} r={4.2} fill={`${q.st.hex}b0`} stroke="#0a0c12" sw={1} />
              {first && n > 1 && (
                <text x={cx + 7} y={cy - 6} fontSize="8.5" fill={TONE.mut} fontFamily={MONO}>
                  ×{n}
                </text>
              )}
            </g>
          );
        })}

        <text x={x0 - 5} y={yB + 3} textAnchor="end" fontSize="8" fill={TONE.mut} opacity="0.65" fontFamily={MONO}>
          0
        </text>
        <text x={x0 - 5} y={ty + 3} textAnchor="end" fontSize="8.5" fill={TONE.up} opacity="0.9" fontFamily={MONO}>
          1×
        </text>
        <text x={tx} y={yB + 11} textAnchor="middle" fontSize="8.5" fill={TONE.up} opacity="0.9" fontFamily={MONO}>
          1×
        </text>
        <text x={x1} y={yB + 11} textAnchor="end" fontSize="8" fill={TONE.mut} opacity="0.65" fontFamily={MONO}>
          {max.toFixed(1)}×
        </text>
        <text x={(x0 + x1) / 2} y={h - 3} textAnchor="middle" fontSize="8" fill={TONE.mut} opacity="0.75" letterSpacing="0.6">
          supply voted, against its own bar
        </text>
        <text transform={`translate(9 ${(yT + yB) / 2}) rotate(-90)`} textAnchor="middle" fontSize="8" fill={TONE.mut} opacity="0.75" letterSpacing="0.6">
          holders
        </text>
      </svg>

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-mut">
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2 rounded-full" style={{ background: TONE.up }} /> on track
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2 rounded-full" style={{ background: TONE.warn }} /> short
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2 rounded-full" style={{ background: TONE.down }} /> failed
        </span>
        <span className="ml-auto inline-flex items-center gap-2">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-white/35" /> vote
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rotate-45 bg-white/35" /> takeover
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-[1px] bg-white/35" /> buyback
          </span>
        </span>
      </div>
    </div>
  );
}

/** Row of dots: filled up to the threshold. A 2-of-5 reads as a shape, not a fraction. */
export function SignerDots({ signers, threshold, ok }: { signers: number; threshold: number; ok: boolean }) {
  const n = Math.min(signers, 14);
  return (
    <span className="inline-flex items-center gap-[3px]" aria-hidden>
      {Array.from({ length: n }, (_, i) => (
        <span key={i} className={clsx("h-1.5 w-1.5 rounded-full", i < threshold ? (ok ? "bg-up" : "bg-warn") : "bg-white/15")} />
      ))}
    </span>
  );
}
