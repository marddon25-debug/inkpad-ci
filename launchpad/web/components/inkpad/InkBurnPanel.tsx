"use client";
// Buyback and burn for one INK Launcher token (PadBurner). Everyone sees what has been burned; the token's creator
// sets it up, changes the split and runs a buyback. Every figure is read from the chain ("-" when it was not), a run
// always carries a price floor, and "Burned" appears only after the run's success receipt.
import { useCallback, useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { readContract, readContracts, writeContract } from "wagmi/actions";
import { erc20Abi, formatUnits, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { execNow } from "@/lib/client/tradeConsts";
import { chainSaidNo } from "@/lib/server/chainAnswer";
import { fmtBps, shortAddr } from "@/lib/format";
import { INK_BURNER_ABI, INK_BURNER_FACTORY_ABI, INK_BURN_VAULT_ABI, inkBurnBps, inkBurnFloor, inkBurnProblem, inkBurnSalt, inkBurnSpend, inkBurnerFactory } from "@/lib/inkpad/burn";
import { inkSend } from "@/lib/inkpad/sent";
import { inkAgo } from "./inkBits";
import { inkChain, inkTxUrl } from "./inkChain";
import { InkLate } from "./InkLate";

const ZERO = /^0x0{40}$/;
const LABEL = "block text-[12.5px] font-medium text-fg/90";
const HINT = "mt-1 block text-[11.5px] leading-relaxed text-mut";
/** Fees, the creator tax and the price moving between the quote and the block: the default room under the price. */
const TOLERANCE_PCT = 12;
const amount = (raw: bigint | null, decimals: number) => (raw === null ? "-" : Number(formatUnits(raw, decimals)).toLocaleString("en-US", { maximumFractionDigits: 4 }));

interface State {
  creator: Address | null; vaultMarketing: Address | null; marketingBps: number | null;
  burner: Address | null; predicted: Address | null;
  burnBps: number | null; auto: boolean | null; wallet: Address | null;
  burned: bigint | null; spent: bigint | null; carry: bigint | null; lastRun: number | null; balance: bigint | null;
}
const EMPTY: State = { creator: null, vaultMarketing: null, marketingBps: null, burner: null, predicted: null, burnBps: null, auto: null, wallet: null, burned: null, spent: null, carry: null, lastRun: null, balance: null };

export function InkBurnPanel({ token, vault, symbol, quoteSymbol, quoteDecimals, priceBase, onDone }: {
  token: string; vault: string; symbol: string; quoteSymbol: string; quoteDecimals: number; priceBase: number; onDone?: () => void;
}) {
  const cfg = inkChain();
  const factory = inkBurnerFactory();
  const { address: me } = useAccount();
  const [s, setS] = useState<State>(EMPTY);
  const [pct, setPct] = useState("100");
  const [wallet, setWallet] = useState("");
  const [auto, setAuto] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ hash: string; text: string } | null>(null);
  const [late, setLate] = useState<Hex | null>(null); // sent, and Ink has not answered for a while

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const load = useCallback(async function read(tries = 0): Promise<void> {
    if (!cfg || !factory) return;
    clearTimeout(timer.current);
    const again = () => { if (tries < 6) timer.current = setTimeout(() => void read(tries + 1), 4_000); };
    /** a node did not answer (the chain's own "no" is an answer) */
    const lost = (r: { status: string; error?: unknown } | undefined) => !r || (r.status !== "success" && !chainSaidNo(r.error));
    const chainId = cfg.chainId;
    const ok = <T,>(r: { status: string; result?: unknown } | undefined): T | null => (r && r.status === "success" ? (r.result as T) : null);
    try {
      const base = await readContracts(wagmiConfig, { allowFailure: true, contracts: [
        { chainId, address: vault as Address, abi: INK_BURN_VAULT_ABI, functionName: "creator" },
        { chainId, address: vault as Address, abi: INK_BURN_VAULT_ABI, functionName: "marketing" },
        { chainId, address: vault as Address, abi: INK_BURN_VAULT_ABI, functionName: "marketingBps" },
        { chainId, address: factory, abi: INK_BURNER_FACTORY_ABI, functionName: "burnerOf", args: [token as Address] },
      ] as never }) as readonly { status: string; result?: unknown; error?: unknown }[];
      if (lost(base[0]) || lost(base[3])) return again(); // the last figures stay
      const creator = ok<Address>(base[0]);
      const found = ok<Address>(base[3]);
      const burner = found && !ZERO.test(found) ? found : null;
      const next: State = { ...EMPTY, creator, vaultMarketing: ok<Address>(base[1]), marketingBps: ok<number>(base[2]), burner };
      const salt = inkBurnSalt(token);
      if (!burner && creator && salt) {
        next.predicted = await readContract(wagmiConfig, { chainId, address: factory, abi: INK_BURNER_FACTORY_ABI, functionName: "predict", args: [creator, salt] }).catch(() => null);
      }
      if (burner) {
        const r = await readContracts(wagmiConfig, { allowFailure: true, contracts: [
          ...(["burnBps", "auto_", "marketingWallet", "burnedTotal", "quoteSpentTotal", "burnCarry", "lastRun", "quote"] as const).map((functionName) => ({ chainId, address: burner, abi: INK_BURNER_ABI, functionName })),
        ] as never }) as readonly { status: string; result?: unknown; error?: unknown }[];
        if (r.some(lost)) again();
        // the pair coin is the burner's own record of it, fixed when it was created
        const pair = ok<Address>(r[7]);
        const balance = pair ? await readContract(wagmiConfig, { chainId, address: pair, abi: erc20Abi, functionName: "balanceOf", args: [burner] }).catch(() => null) : null;
        const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
        Object.assign(next, { burnBps: n(ok(r[0])), auto: ok<boolean>(r[1]), wallet: ok<Address>(r[2]), burned: ok<bigint>(r[3]), spent: ok<bigint>(r[4]), carry: ok<bigint>(r[5]), lastRun: n(ok(r[6])), balance });
      }
      setS(next);
    } catch { again(); /* a failed read leaves the last figures; nothing is invented */ }
  }, [cfg, factory, token, vault]);
  useEffect(() => { void load(); return () => clearTimeout(timer.current); }, [load]);
  // the form starts from the burner's own settings once they are read
  useEffect(() => {
    if (s.burnBps !== null) setPct(String(s.burnBps / 100));
    if (s.wallet && !ZERO.test(s.wallet)) setWallet(s.wallet);
    if (s.auto !== null) setAuto(s.auto);
  }, [s.burnBps, s.wallet, s.auto]);

  if (!cfg || !factory) return null;
  const isCreator = !!me && !!s.creator && me.toLowerCase() === s.creator.toLowerCase();
  if (!s.burner && !isCreator) return null;

  const bps = inkBurnBps(pct);
  const problem = inkBurnProblem({ burnBps: bps, wallet: wallet.trim(), burner: s.burner ?? s.predicted ?? undefined });
  const spend = s.balance !== null && s.carry !== null && s.burnBps !== null ? inkBurnSpend(s.balance, s.carry, s.burnBps) : null;
  const floor = spend === null ? null : inkBurnFloor(spend, quoteDecimals, priceBase, TOLERANCE_PCT);

  /** `to`: the contract it calls. The buttons stay shut until Ink has answered: a buyback pressed twice would spend twice. */
  async function tx(label: string, to: Address, send: () => Promise<Hex>, text: string) {
    setBusy(label);
    const { hash } = await inkSend(me!, to, send, { onSent: () => setBusy("Waiting for the transaction"), onLate: setLate });
    setDone({ hash, text });
  }
  async function act(job: () => Promise<void>) {
    if (busy || !me) return;
    setError(""); setDone(null);
    try { await (await execNow()).ensureChain(cfg!.chainId); await job(); await load(); onDone?.(); }
    catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setError(/user rejected|denied/i.test(m) ? "You cancelled it in your wallet. Nothing changed." : m.split("\n")[0].slice(0, 240));
    } finally { setLate(null); setBusy(""); }
  }
  const chainId = cfg.chainId;
  const to = (/^0x[0-9a-fA-F]{40}$/.test(wallet.trim()) ? wallet.trim() : "0x0000000000000000000000000000000000000000") as Address;

  const setUp = () => act(async () => {
    const salt = inkBurnSalt(token);
    if (!s.predicted || !salt || bps === null || problem) return;
    if (!s.vaultMarketing || s.vaultMarketing.toLowerCase() !== s.predicted.toLowerCase()) {
      await tx("Step 1 of 2: point the marketing share at the burner", vault as Address, () => writeContract(wagmiConfig, { chainId, account: me!, address: vault as Address, abi: INK_BURN_VAULT_ABI, functionName: "setMarketing", args: [s.predicted!] }), "Marketing share pointed at the burner");
    }
    await tx("Step 2 of 2: create the burner", factory, () => writeContract(wagmiConfig, { chainId, account: me!, address: factory, abi: INK_BURNER_FACTORY_ABI, functionName: "create", args: [token as Address, salt, to, bps, auto] }), "Buyback and burn is set up");
  });
  const save = () => act(async () => {
    if (!s.burner || bps === null || problem) return;
    await tx("Sign the new settings in your wallet", s.burner, () => writeContract(wagmiConfig, { chainId, account: me!, address: s.burner!, abi: INK_BURNER_ABI, functionName: "configure", args: [to, bps, auto] }), "Settings saved");
  });
  const run = () => act(async () => {
    if (!s.burner || floor === null) return;
    await tx("Sign the buyback in your wallet", s.burner, () => writeContract(wagmiConfig, { chainId, account: me!, address: s.burner!, abi: INK_BURNER_ABI, functionName: "run", args: [floor] }), "Buyback ran");
  });

  return (
    <section className="card space-y-4 p-5" aria-label="Buyback and burn" data-ink-burn>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-fg">Buyback and burn</h2>
        {s.burner ? <span className="text-[11.5px] text-mut">{s.auto ? "Daily, automatic" : "Run by the creator"}</span> : null}
      </div>

      {s.burner ? (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-[13px]">
          <div><dt className="text-mut">Burned</dt><dd className="mt-0.5 font-semibold text-fg tabular-nums" data-ink-burned>{amount(s.burned, 18)} {symbol}</dd></div>
          <div><dt className="text-mut">Spent on buybacks</dt><dd className="mt-0.5 font-semibold text-fg tabular-nums">{amount(s.spent, quoteDecimals)} {quoteSymbol}</dd></div>
          <div><dt className="text-mut">Share burned</dt><dd className="mt-0.5 text-fg">{s.burnBps === null ? "-" : fmtBps(s.burnBps)}</dd></div>
          <div><dt className="text-mut">Last run</dt><dd className="mt-0.5 text-fg">{inkAgo(s.lastRun ?? 0)}</dd></div>
          <div><dt className="text-mut">Waiting for the next run</dt><dd className="mt-0.5 text-fg tabular-nums">{amount(s.balance, quoteDecimals)} {quoteSymbol}</dd></div>
          <div><dt className="text-mut">Rest goes to</dt><dd className="mt-0.5 text-fg">{s.burnBps === 10_000 ? "Nothing left over" : s.wallet && !ZERO.test(s.wallet) ? shortAddr(s.wallet) : "-"}</dd></div>
        </dl>
      ) : (
        <p className="text-[13px] leading-relaxed text-mut">
          Use the marketing share of your creator tax to buy {symbol} back and burn it. You choose how much of that share is burned; the rest goes to your wallet.
          {s.marketingBps === 0 ? " Your tax split sends nothing to marketing right now, so there would be nothing to burn until you change the split." : s.marketingBps !== null ? ` Your tax split sends ${fmtBps(s.marketingBps)} of the creator tax to marketing.` : ""}
        </p>
      )}

      {isCreator ? (
        <div className="space-y-3 border-t border-white/[0.06] pt-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block"><span className={LABEL}>Share to burn (%)</span>
              <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" value={pct} onChange={(e) => setPct(e.target.value.replace(/[^\d.]/g, ""))} data-ink-burn-pct />
            </label>
            <label className="block"><span className={LABEL}>Wallet for the rest</span>
              <input className="input mt-1 w-full font-mono text-[12.5px]" autoComplete="off" spellCheck={false} placeholder="0x..." value={wallet} onChange={(e) => setWallet(e.target.value.trim())} disabled={bps === 10_000} />
            </label>
          </div>
          <label className="flex min-h-[44px] items-center gap-2.5 text-[13px] text-fg/90">
            <input type="checkbox" className="h-4 w-4" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
            Let the platform run it once a day
          </label>
          <span className={HINT}>These settings are yours and can be changed at any time, including for funds already waiting. Automatic runs need the platform&apos;s keeper to be switched on.</span>
          {problem ? <p className="text-[12.5px] text-warn" role="alert">{problem}</p> : null}
          <div className="flex flex-wrap gap-2.5">
            {s.burner ? (
              <>
                <button type="button" className="btn-primary min-h-[44px] flex-1 px-4" disabled={!!busy || floor === null || spend === null || spend === 0n} onClick={run} data-ink-burn-run>
                  {spend !== null && spend > 0n ? `Buy back with ${amount(spend, quoteDecimals)} ${quoteSymbol}` : "Nothing to buy back yet"}
                </button>
                <button type="button" className="btn min-h-[44px] px-4" disabled={!!busy || !!problem} onClick={save}>Save settings</button>
              </>
            ) : (
              <button type="button" className="btn-primary min-h-[44px] flex-1 px-4" disabled={!!busy || !!problem || !s.predicted} onClick={setUp} data-ink-burn-setup>Set up buyback and burn</button>
            )}
          </div>
          {s.burner && spend !== null && spend > 0n ? (
            <span className={HINT}>{floor === null ? "The price did not read, so a buyback cannot be sent safely right now." : `The buyback must burn at least ${amount(floor, 18)} ${symbol}, or the buy is skipped and waits for the next run.`}</span>
          ) : null}
        </div>
      ) : null}

      {busy ? <p className="text-[12.5px] text-mut" role="status">{busy}</p> : null}
      <InkLate hash={late} />
      {error ? <p className="text-[12.5px] text-down" role="alert">{error}</p> : null}
      {done ? <p className="text-[12.5px] text-up" role="status">{done.text}. <a className="underline" href={inkTxUrl(cfg, done.hash)} target="_blank" rel="noreferrer">View transaction</a></p> : null}
    </section>
  );
}
