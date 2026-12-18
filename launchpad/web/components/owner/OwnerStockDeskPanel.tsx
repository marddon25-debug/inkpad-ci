"use client";
// Owner: STARKPad stock desk (cairo/stock_desk UniStockDesk), funded little by little.
//  - Deposit: USDC or any listed stock, a plain ERC20 transfer to the desk from the connected Starknet wallet.
//  - Inventory: each stock's balance + USD value, the USDC float, and how much each side can fill right now.
//  - Withdraw: owner only (UniStockDesk.withdraw to the connected owner wallet).
// History lists only moves whose receipt landed successfully (kept in this browser).
import { useEffect, useMemo, useState } from "react";
import { STOCK_DESK } from "@/lib/starknet/stockDeskConfig";
import { sideText } from "@/lib/starknet/stockDesk";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { decimalToRawExact, fmtUnits, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { sameAddress } from "@/lib/starknet/encode";
import { voyager } from "@/lib/starknet/constants";
import { fmtUsd, shortAddr } from "@/lib/format";
import { useToast } from "@/components/Toast";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { useDeskBalances, useDeskStatus } from "@/components/starknet/StockDeskPanel";

const DASH = "-";
const HIST_KEY = "starkpad:desk-history:v1";
type Move = { hash: string; kind: "deposit" | "withdraw"; asset: string; amount: string; at: number };
const u256 = (x: bigint) => ["0x" + (x & ((1n << 128n) - 1n)).toString(16), "0x" + (x >> 128n).toString(16)];

function loadHist(): Move[] {
  try { return JSON.parse(localStorage.getItem(HIST_KEY) ?? "[]") as Move[]; } catch { return []; }
}

export function OwnerStockDeskPanel() {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [bump, setBump] = useState(0);
  const st = useDeskStatus(bump);
  const bal = useDeskBalances(address, bump).data ?? null;
  const [asset, setAsset] = useState<string>(STOCK_DESK?.usdc ?? "");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState("");
  const [hist, setHist] = useState<Move[]>([]);
  useEffect(() => setHist(loadHist()), []);

  const assets = useMemo(() => STOCK_DESK ? [{ token: STOCK_DESK.usdc, ticker: "USDC", decimals: 6 }, ...STOCK_DESK.stocks.map((s) => ({ token: s.token, ticker: s.ticker, decimals: s.decimals }))] : [], []);
  if (!STOCK_DESK) {
    return (
      <div className="glass mb-4 space-y-1 p-4" data-testid="owner-stock-desk">
        <h3 className="font-display font-bold">STARKPad stock desk</h3>
        <p className="text-[12px] text-mut">Not deployed yet. Follow the lean start in cairo/stock_desk/DEPLOY.md, then fill lib/generated/starknet-stock-desk.json.</p>
      </div>
    );
  }
  const D = STOCK_DESK;
  const s = st.data ?? null;
  const isOwner = !!address && !!s?.owner && sameAddress(address, s.owner);
  const a = assets.find((x) => x.token === asset) ?? assets[0];
  const amount = (() => { const v = decimalToRawExact(text, a.decimals); return v && v > 0n ? v : null; })();
  const walletBal = bal ? bal[a.token.toLowerCase()] ?? null : null;
  const deskBal = a.token === D.usdc ? s?.usdcHeld ?? null : s?.stocks.find((x) => x.token === a.token)?.held ?? null;

  async function run(kind: Move["kind"]) {
    if (!conn || !address || !amount) return;
    setBusy(kind);
    try {
      const call = kind === "deposit"
        ? { contract_address: a.token, entry_point: "transfer", calldata: [D.desk, ...u256(amount)] }
        : { contract_address: D.desk, entry_point: "withdraw", calldata: [a.token, ...u256(amount), address] };
      const h = await executeStarknet(conn, [call]);
      const r = await waitStarknetTx(h);
      if (r.state === "reverted") throw new Error(`Reverted${r.reason ? `: ${r.reason}` : ""}`);
      if (r.state === "timeout") { toast({ kind: "info", text: `Still confirming (${h.slice(0, 10)}…). It shows here once it lands.` }); return; }
      // receipt landed: only now is it history
      const next = [{ hash: h, kind, asset: a.ticker, amount: fmtUnits(amount, a.decimals), at: Date.now() }, ...loadHist()].slice(0, 50);
      try { localStorage.setItem(HIST_KEY, JSON.stringify(next)); } catch { /* private mode */ }
      setHist(next);
      toast({ kind: "ok", text: `${kind === "deposit" ? "Deposited" : "Withdrew"} ${fmtUnits(amount, a.decimals)} ${a.ticker}.` });
      setText("");
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled - nothing was sent." : m });
    } finally {
      setBusy("");
      setBump((b) => b + 1);
    }
  }

  const totalUsd = s ? s.stocks.reduce((t, x) => t + (x.valueUsd ?? 0), 0) + (s.usdcHeld ? Number(s.usdcHeld) / 1e6 : 0) : null;
  const unknownValue = !!s?.stocks.some((x) => x.valueUsd === null && x.held !== null && x.held !== "0");

  return (
    <div className="glass mb-4 space-y-3 p-4" data-testid="owner-stock-desk">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-display font-bold">STARKPad stock desk</h3>
        <span className="font-mono text-sm">{totalUsd === null ? DASH : `${fmtUsd(totalUsd)}${unknownValue ? " +" : ""}`}</span>
      </div>
      <p className="text-[12px] text-mut">
        Fund it little by little: any amount works, and each stock trades as soon as the desk holds some.
        Desk <a className="font-mono underline" href={voyager("contract", D.desk)} target="_blank" rel="noreferrer">{shortAddr(D.desk)}</a>
        {s?.paused ? <span className="ml-1 text-warn">· paused</span> : null}
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <StarknetConnect compact />
        {conn && s?.owner && !isOwner && <span className="text-[11px] text-warn">Not the desk owner ({shortAddr(s.owner)}): deposits work, withdraw is owner only.</span>}
      </div>

      {/* deposit / withdraw */}
      <div className="grid gap-2 sm:grid-cols-[auto_1fr_auto_auto]">
        <select value={a.token} onChange={(e) => { setAsset(e.target.value); setText(""); }} className="input" aria-label="Asset" disabled={!!busy}>
          {assets.map((x) => <option key={x.token} value={x.token}>{x.ticker}</option>)}
        </select>
        <input value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" placeholder={`Amount of ${a.ticker}`} aria-label="Amount" className="input font-mono" disabled={!!busy} />
        <button type="button" className="btn-primary btn-sm min-h-[40px]" disabled={!conn || !amount || !!busy || (walletBal !== null && amount > BigInt(walletBal))} onClick={() => void run("deposit")} data-testid="owner-desk-deposit">
          {busy === "deposit" ? "Confirm in wallet…" : "Deposit"}
        </button>
        <button type="button" className="btn-ghost btn-sm min-h-[40px]" disabled={!isOwner || !amount || !!busy || (deskBal !== null && amount > BigInt(deskBal))} onClick={() => void run("withdraw")} data-testid="owner-desk-withdraw">
          {busy === "withdraw" ? "Confirm in wallet…" : "Withdraw"}
        </button>
      </div>
      <p className="flex flex-wrap gap-x-3 text-[11px] text-mut">
        <span>
          Wallet: {walletBal === null ? DASH : fmtUnits(walletBal, a.decimals)} {a.ticker}
          {walletBal !== null && BigInt(walletBal) > 0n && <button type="button" className="ml-1 underline" onClick={() => setText(rawToDecimal(walletBal, a.decimals))}>Max</button>}
        </span>
        <span>
          Desk: {deskBal === null ? DASH : fmtUnits(deskBal, a.decimals)} {a.ticker}
          {isOwner && deskBal !== null && BigInt(deskBal) > 0n && <button type="button" className="ml-1 underline" onClick={() => setText(rawToDecimal(deskBal, a.decimals))}>All</button>}
        </span>
        {amount && walletBal !== null && amount > BigInt(walletBal) && <span className="text-warn">More than the wallet holds</span>}
      </p>
      <p className="text-[11px] text-mut">Deposit sends a plain transfer to the desk. Stock must be the listed Starknet token (moved from Arc over the Hyperlane route); a stock that isn&apos;t listed on the desk yet is held but not traded.</p>

      {/* inventory */}
      <div className="overflow-x-auto">
        <table className="w-full text-[12px]">
          <thead className="text-left text-[10px] uppercase tracking-wider text-mut">
            <tr><th className="py-1 pr-2">Asset</th><th className="pr-2 text-right">Held</th><th className="pr-2 text-right">Price</th><th className="pr-2 text-right">Value</th><th className="pr-2 text-right">Buys up to</th><th className="pr-2 text-right">Sells up to</th><th className="text-right">Fee</th></tr>
          </thead>
          <tbody className="divide-y divide-white/[0.05] font-mono tabular-nums">
            <tr>
              <td className="py-1.5 pr-2 font-sans font-semibold">USDC</td>
              <td className="pr-2 text-right">{s?.usdcHeld == null ? DASH : fmtUnits(s.usdcHeld, 6, 2)}</td>
              <td className="pr-2 text-right">$1.00</td>
              <td className="pr-2 text-right">{s?.usdcHeld == null ? DASH : fmtUsd(Number(s.usdcHeld) / 1e6)}</td>
              <td className="pr-2 text-right text-mut" colSpan={3}>pays out sales</td>
            </tr>
            {(s?.stocks ?? D.stocks.map(() => null)).map((x, i) => {
              const meta = D.stocks[i];
              return (
                <tr key={meta.token}>
                  <td className="py-1.5 pr-2 font-sans font-semibold">{meta.ticker}{x && !x.listed && <span className="ml-1 font-normal text-mut">not listed</span>}{x?.halted && <span className="ml-1 font-normal text-warn">halted</span>}</td>
                  <td className="pr-2 text-right">{x?.held == null ? DASH : fmtUnits(x.held, meta.decimals)}</td>
                  <td className="pr-2 text-right">{fmtUsd(x?.priceUsd)}</td>
                  <td className="pr-2 text-right">{fmtUsd(x?.valueUsd)}</td>
                  <td className="pr-2 text-right" title={x && x.buy !== "open" ? sideText(x.buy, "buy", meta.ticker) : undefined}>{!x ? DASH : x.buy === "open" ? `${fmtUnits(x.maxBuyUsdc, 6, 2)} USDC` : <span className="font-sans text-mut">not yet</span>}</td>
                  <td className="pr-2 text-right" title={x && x.sell !== "open" ? sideText(x.sell, "sell", meta.ticker) : undefined}>{!x ? DASH : x.sell === "open" ? `${fmtUnits(x.maxSellUsdc, 6, 2)} USDC` : <span className="font-sans text-mut">not yet</span>}</td>
                  <td className="text-right">{x?.spreadBps == null ? DASH : `${(x.spreadBps / 100).toFixed(2)}%`}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {st.error && !s && <p className="text-[12px] text-danger">{st.error}</p>}
      <p className="text-[11px] text-mut">&quot;Buys up to&quot; is capped by the stock the desk holds, &quot;Sells up to&quot; by its USDC; both also by the on-chain rate limits.</p>

      {hist.length > 0 && (
        <details className="text-[12px]">
          <summary className="cursor-pointer font-semibold">Your landed moves ({hist.length})</summary>
          <ul className="mt-1 space-y-0.5">
            {hist.map((m) => (
              <li key={m.hash} className="flex items-center justify-between gap-2">
                <span className="text-mut">{new Date(m.at).toLocaleString()} · {m.kind === "deposit" ? "Deposit" : "Withdraw"} {m.amount} {m.asset}</span>
                <a className="shrink-0 underline" href={voyager("tx", m.hash)} target="_blank" rel="noreferrer">view</a>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
