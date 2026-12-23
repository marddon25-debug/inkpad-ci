"use client";
// Beside the card on a wide screen: every network around Ink. The one in use is joined to it, a drop shows which way the
// money goes, and a tap on another one picks it.
import { ChainLogo } from "@/components/ChainLogo";
import { INK_ID, OTHERS } from "@/lib/inkpad/bridge/chains";
import { Net, vars } from "./parts";

/** Six close by, the rest further out. Places in hundredths of the width, from the middle. */
const NEAR = 6;
const place = (i: number, n: number, rx: number, ry: number, turn: number) => { const a = ((i / n) * 360 + turn) * (Math.PI / 180); return { x: Math.cos(a) * rx, y: Math.sin(a) * ry }; };
const ALL = [...OTHERS.map((c) => ({ id: c.id, name: c.name })), { id: 0, name: "Solana" }];
const SPOTS = ALL.map((c, i) => ({ ...c, ...(i < NEAR ? place(i, NEAR, 25.5, 17, 200) : place(i - NEAR, ALL.length - NEAR, 44, 28.5, 184)), size: i < NEAR ? 50 : 40 }));

export function Sky({ far, out, locked, onPick, onSolana }: { /** 0 = Solana */ far: number; out: boolean; /** a list is being sent: its network stays */ locked: boolean; onPick: (chainId: number) => void; onSolana: () => void }) {
  const on = SPOTS.find((s) => s.id === far) ?? SPOTS[0], long = Math.hypot(on.x, on.y), deg = (Math.atan2(on.y, on.x) * 180) / Math.PI;
  return (
    <div className="ib-sky" role="group" aria-label="Networks" data-out={out ? "" : undefined}>
      <span className="ib-ray" aria-hidden style={vars({ "--long": long, "--deg": `${deg}deg` })}><i key={`${on.id}${out}`} /></span>
      <span className="ib-sun"><Net id={INK_ID} size={70} /></span>
      {SPOTS.map((s, i) => (
        <button key={s.id} type="button" title={s.name} aria-label={s.name} aria-pressed={s.id === on.id} disabled={locked} onClick={() => (s.id ? onPick(s.id) : onSolana())} style={vars({ "--x": s.x, "--y": s.y, "--i": i })}>
          {s.id ? <Net id={s.id} size={s.size} /> : <span className="ib-net" style={{ width: s.size, height: s.size }}><ChainLogo bare chainKey="solana-mainnet" label="Solana" size={s.size} /></span>}
        </button>
      ))}
    </div>
  );
}
