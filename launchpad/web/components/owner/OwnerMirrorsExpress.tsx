"use client";
// Owner: how Uni stocks trade with users' money only (no pool, no bot, no platform float):
//   - MirrorExpress on Arc matches buyers and sellers at the on-chain price (P2P, instant);
//   - otherwise a buyer's own USDC buys the real stock on Robinhood into their wallet, they lock it, and
//     hub v2 fast-mints it on a voucher (capped per mirror; CCIP confirms it ~40 min later).
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatUnits, type PublicClient } from "viem";
import { getPublicClient } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { expressAbi } from "@/lib/client/mirrorExpress";

type Engine = typeof import("@/lib/mirrorsDeploy");
const hubFast = [
  { type: "function", name: "fastSigner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "fastFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "fastOutstanding", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;
const extra = [
  { type: "function", name: "freeUsdc", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "usdcHeld", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "usdcOwed", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "operatorLimitAvailable", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;
// Express v3 (bot-filled buys, fee-insured)
const v3 = ["insurance", "drawnOut", "iouTotal", "drawRoom", "operatorLimitAvailable"].map((name) => ({ type: "function", name, stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }) as const);
const v3Fee = [{ type: "function", name: "fillFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] }] as const;

export function OwnerMirrorsExpress() {
  const { cfg } = useChain();
  const show = cfg.chainId === 5042;
  const [eng, setEng] = useState<Engine | null>(null);
  const [info, setInfo] = useState<Record<string, bigint | boolean | number | string | null> | null>(null);
  useEffect(() => { if (show) void import("@/lib/mirrorsDeploy").then(setEng); }, [show]);
  const ex = useMemo(() => eng?.mirrorsPlan().express.address ?? null, [eng]);

  const load = useCallback(async () => {
    if (!eng || !ex) return;
    const arc = getPublicClient(wagmiConfig, { chainId: 5042 }) as unknown as PublicClient;
    const code = await arc.getCode({ address: ex }).catch(() => null);
    const live = !!code && code !== "0x";
    const r = (p: Promise<unknown>) => p.then((x) => x as bigint).catch(() => null);
    const plan = eng.mirrorsPlan();
    const hub = plan.hub.robinhood.address;
    const hubCode = await arc.getCode({ address: hub }).catch(() => null);
    const hubLive = !!hubCode && hubCode !== "0x";
    const [free, held, owed, n, signer, feeBps] = await Promise.all([
      live ? r(arc.readContract({ address: ex, abi: extra, functionName: "freeUsdc" })) : null,
      live ? r(arc.readContract({ address: ex, abi: extra, functionName: "usdcHeld" })) : null,
      live ? r(arc.readContract({ address: ex, abi: extra, functionName: "usdcOwed" })) : null,
      live ? r(arc.readContract({ address: ex, abi: expressAbi, functionName: "orderCount" })) : null,
      hubLive ? arc.readContract({ address: hub, abi: hubFast, functionName: "fastSigner" }).catch(() => null) : null,
      hubLive ? arc.readContract({ address: hub, abi: hubFast, functionName: "fastFeeBps" }).then(Number).catch(() => null) : null,
    ]);
    const outs = hubLive ? await Promise.all(plan.assets.map((a) => arc.readContract({ address: hub, abi: hubFast, functionName: "fastOutstanding", args: [a.token] }).catch(() => 0n))) : [];
    // the relayer (instant deliveries on Arc, sales on Robinhood) pays ~$0.01 of gas per trade
    const RELAYER = "0x0A35e02cFD8dFBb859b151ef7446CD115CAa8058" as const;
    const rhc = getPublicClient(wagmiConfig, { chainId: 4663 }) as unknown as PublicClient | undefined;
    const [relArc, relRh] = await Promise.all([arc.getBalance({ address: RELAYER }).catch(() => null), rhc ? rhc.getBalance({ address: RELAYER }).catch(() => null) : null]);
    const cc = await arc.getCode({ address: plan.courier.address }).catch(() => null);
    const courierLive = !!cc && cc !== "0x";
    const x3 = plan.expressV3.address;
    const c3 = await arc.getCode({ address: x3 }).catch(() => null);
    const v3Live = !!c3 && c3 !== "0x";
    const [ins, out, ious, room, day, fill] = v3Live
      ? await Promise.all([...v3.map((f) => r(arc.readContract({ address: x3, abi: [f], functionName: f.name } as never))), arc.readContract({ address: x3, abi: v3Fee, functionName: "fillFeeBps" }).then(Number).catch(() => null)])
      : [null, null, null, null, null, null];
    setInfo({ relArc, relRh, courierLive, v3Live, ins, out, ious, room, day, fill, live, free, held, owed, n, hubLive, fastOn: !!signer && signer !== "0x0000000000000000000000000000000000000000", feeBps, unconfirmed: outs.filter((x) => (x as bigint) > 0n).length });
  }, [eng, ex]);
  useEffect(() => { void load(); const t = setInterval(load, 30_000); return () => clearInterval(t); }, [load]);

  if (!show || !eng || !ex) return null;
  const u = (v: unknown) => (typeof v === "bigint" ? Number(formatUnits(v, 6)).toLocaleString(undefined, { maximumFractionDigits: 2 }) : "-");
  return (
    <div className="glass mb-4 space-y-2 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-display font-bold">Uni stocks Express</h2>
        <span className="text-[12px] text-mut">{info ? (info.live ? "live" : "not deployed: run steps 9-10 above") : "reading…"}</span>
      </div>
      <p className="hint">
        No pool, no bot and no UniPad money: a buy fills instantly from a waiting seller (P2P, the seller is paid from the buyer&apos;s USDC);
        otherwise the buyer&apos;s own USDC buys the real stock on Robinhood Chain into their wallet, they lock it in the vault and receive the
        Uni token on Arc within a minute by fast-mint voucher (Chainlink confirms it about 40 minutes later). Sells fill from a waiting buyer&apos;s
        USDC, or redeem the real stock to the seller&apos;s own wallet. The instant route: the buyer signs ONE Arc transaction; Relay&apos;s
        solver buys the real stock on Robinhood Chain and locks it for the courier, which delivers the Uni token on Arc in seconds.
      </p>
      {info && (
        <ul className="space-y-0.5 text-[12px] text-mut">
          {info.live ? <li>Express: {u(info.free)} USDC free · {u(info.held)} held by waiting buys · {u(info.owed)} owed to waiting sells · {String(info.n ?? "-")} orders so far</li> : null}
          <li>
            Relayer 0x0A35…8058 gas: {typeof info.relArc === "bigint" ? `${(Number(info.relArc) / 1e18).toFixed(2)} USDC on Arc` : "-"} · {typeof info.relRh === "bigint" ? `${(Number(info.relRh) / 1e18).toFixed(5)} ETH on Robinhood` : "-"}
            {(typeof info.relArc === "bigint" && info.relArc < 500_000_000_000_000_000n) || (typeof info.relRh === "bigint" && info.relRh < 500_000_000_000_000n) ? <span className="text-warn"> · LOW: top it up (2 USDC on Arc, 0.003 ETH on Robinhood) or instant trades fall back to ~40 min</span> : null}
          </li>
          <li>
            Instant buy route (one Arc signature): courier {short(eng.mirrorsPlan().courier.address)} {info.courierLive ? "live" : "not deployed"} ·
            Robinhood router {short(eng.mirrorsPlan().buyRouter.address)} (steps &quot;courier&quot; + &quot;buy router&quot; above; the relayer needs Arc USDC for gas)
          </li>
          <li>
            Fast mint: {info.hubLive ? (info.fastOn ? `on · fee ${typeof info.feeBps === "number" ? (info.feeBps / 100).toFixed(2) : "-"}% · ${String(info.unconfirmed)} stock(s) with deliveries awaiting Chainlink` : "OFF (the guardian switched it off, or not set yet)") : "hub v2 not deployed yet"}
          </li>
        </ul>
      )}
    </div>
  );
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
