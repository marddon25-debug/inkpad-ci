"use client";
// INK Launcher's Airdrop: a developer sends one token to many wallets in one transaction (PadAirdrop, no fee, no
// owner). The list is read into exact amounts by lib/inkpad/airdrop.ts; the wallet approves exactly the list's total
// (never an unlimited allowance) and then signs the send. "Sent" is shown only after the send's success receipt.
import { useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { readContract, waitForTransactionReceipt } from "wagmi/actions";
import { erc20Abi, formatUnits } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { chainSaidNo } from "@/lib/server/chainAnswer";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { ExternalLink } from "@/components/icons";
import { INKPAD } from "@/lib/inkpad/site";
import { INK_AIRDROP_ABI, INK_AIRDROP_MAX, inkAirdropAddress, inkAirdropArgs, inkAirdropBlocker, inkAirdropParse } from "@/lib/inkpad/airdrop";
import { askWrite } from "@/lib/inkpad/askWallet";
import { newTrade, tellPlan } from "@/lib/inkpad/tradeStep";
import { inkChain, inkTxUrl } from "./inkChain";
import { useTradeStep } from "./useTradeStep";

const LABEL = "block text-[12.5px] font-medium text-fg/90";
const HINT = "mt-1 block text-[11.5px] leading-relaxed text-mut";
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const show = (raw: bigint, decimals: number) => Number(formatUnits(raw, decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 });

interface Tok { symbol: string; decimals: number; balance: bigint | null }

export function InkAirdrop() {
  const cfg = inkChain();
  const air = inkAirdropAddress();
  const { address, isConnected } = useAccount();
  const [token, setToken] = useState("");
  const [tok, setTok] = useState<Tok | null>(null);
  const [tokError, setTokError] = useState("");
  const [text, setText] = useState("");
  const [each, setEach] = useState("");
  const [busy, setBusy] = useState(false);
  const says = useTradeStep(busy, "Getting ready…"); // what the send waits for, on its button
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ hash: string; wallets: number; total: bigint; symbol: string; decimals: number } | null>(null);

  // the token's own symbol, decimals and the connected wallet's balance, read from the chain
  useEffect(() => {
    setTok(null); setTokError("");
    if (!cfg || !ADDR.test(token)) return;
    let live = true, tries = 0;
    let later: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const a = token as `0x${string}`;
        const [symbol, decimals] = await Promise.all([
          readContract(wagmiConfig, { chainId: cfg.chainId, address: a, abi: erc20Abi, functionName: "symbol" }),
          readContract(wagmiConfig, { chainId: cfg.chainId, address: a, abi: erc20Abi, functionName: "decimals" }),
        ]);
        let balance: bigint | null = null;
        if (address) {
          try { balance = await readContract(wagmiConfig, { chainId: cfg.chainId, address: a, abi: erc20Abi, functionName: "balanceOf", args: [address] }); } catch { balance = null; }
        }
        if (live) { setTokError(""); setTok({ symbol: String(symbol), decimals: Number(decimals), balance }); }
      } catch (e) {
        if (!live) return;
        // (only the chain can say it is no token; a node that did not answer is asked again)
        const no = chainSaidNo(e);
        setTokError(no ? "That address is not a token on Ink." : "Could not read that token just now.");
        if (!no && ++tries <= 5) later = setTimeout(() => void read(), 2_000 * tries);
      }
    };
    void read();
    return () => { live = false; clearTimeout(later); };
  }, [cfg, token, address, done]);

  const list = useMemo(() => (tok ? inkAirdropParse(text, tok.decimals, each) : null), [tok, text, each]);
  const blocker = !tok ? null : list ? inkAirdropBlocker(list, tok.balance) : null;
  const args = list && !blocker ? inkAirdropArgs(token, list) : null;
  const typed = text.trim().length > 0;

  async function send() {
    if (!cfg || !air || !address || !tok || !list || !args || busy) return;
    setError(""); setDone(null); setBusy(true); newTrade();
    try {
      await ensureChain(cfg.chainId);
      const a = token as `0x${string}`;
      const allowance = await readContract(wagmiConfig, { chainId: cfg.chainId, address: a, abi: erc20Abi, functionName: "allowance", args: [address, air] });
      tellPlan(allowance < list.total ? ["allow", "trade"] : ["trade"]);
      if (allowance < list.total) {
        const h = await askWrite(wagmiConfig, { chainId: cfg.chainId, account: address, address: a, abi: erc20Abi, functionName: "approve", args: [air, list.total] });
        const r = await waitForTransactionReceipt(wagmiConfig, { hash: h, chainId: cfg.chainId });
        if (r.status !== "success") throw new Error("The approval did not go through.");
      }
      const hash = await askWrite(wagmiConfig, { chainId: cfg.chainId, account: address, address: air, abi: INK_AIRDROP_ABI, functionName: "send", args });
      const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: cfg.chainId });
      if (receipt.status !== "success") throw new Error("The airdrop transaction failed. Nothing was sent.");
      setDone({ hash, wallets: list.rows.length, total: list.total, symbol: tok.symbol, decimals: tok.decimals });
      setText("");
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setError(/user rejected|denied/i.test(m) ? "You cancelled it in your wallet. Nothing was sent." : m.split("\n")[0].slice(0, 240));
    } finally {
      setBusy(false);
    }
  }

  if (!air) {
    return (
      <div className="card p-6 text-center" role="status" data-ink-airdrop-off>
        <p className="text-[15px] font-semibold text-fg">The airdrop tool is not switched on yet.</p>
        <p className="mt-2 text-[13px] leading-relaxed text-mut">Its contract has not been deployed on {INKPAD.chainLabel}. Nothing can be sent from this page until it is.</p>
      </div>
    );
  }

  return (
    <div className="space-y-5" data-ink-airdrop>
      <section className="card space-y-4 p-5" aria-label="Token">
        <label className="block"><span className={LABEL}>Token address</span>
          <input className="input mt-1 w-full font-mono text-[13px]" autoComplete="off" spellCheck={false} placeholder="0x..." value={token} onChange={(e) => { setToken(e.target.value.trim()); setDone(null); }} data-ink-airdrop-token />
          <span className={HINT}>
            {tokError ? <span className="text-down">{tokError}</span>
              : tok ? `${tok.symbol}. Your wallet holds ${tok.balance === null ? "-" : show(tok.balance, tok.decimals)}.`
              : "The token you want to send, on Ink."}
          </span>
        </label>
      </section>

      <section className="card space-y-4 p-5" aria-label="Wallets">
        <label className="block"><span className={LABEL}>Wallets and amounts</span>
          <textarea className="input mt-1 min-h-[180px] w-full font-mono text-[12.5px] leading-relaxed" spellCheck={false} placeholder={"0xWallet 1000\n0xWallet 250.5"} value={text} onChange={(e) => { setText(e.target.value); setDone(null); }} data-ink-airdrop-list />
          <span className={HINT}>One wallet per line, then the amount. Up to {INK_AIRDROP_MAX} wallets in one airdrop.</span>
        </label>
        <label className="block sm:max-w-xs"><span className={LABEL}>Same amount for every wallet</span>
          <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" placeholder="Optional" value={each} onChange={(e) => setEach(e.target.value.replace(/[^\d.]/g, ""))} data-ink-airdrop-each />
          <span className={HINT}>Used for lines that have a wallet and no amount.</span>
        </label>
      </section>

      <section className="card space-y-3 p-5" aria-label="Summary">
        <dl className="space-y-2 text-[13.5px]">
          <div className="flex items-baseline justify-between gap-3"><dt className="text-mut">Wallets</dt><dd className="font-semibold text-fg" data-ink-airdrop-count>{list && !list.problem ? list.rows.length.toLocaleString("en-US") : "-"}</dd></div>
          <div className="flex items-baseline justify-between gap-3"><dt className="text-mut">Total to send</dt><dd className="font-semibold text-fg" data-ink-airdrop-total>{tok && list && !list.problem ? `${show(list.total, tok.decimals)} ${tok.symbol}` : "-"}</dd></div>
          <div className="flex items-baseline justify-between gap-3"><dt className="text-mut">Fee</dt><dd className="font-semibold text-fg">None, only network gas</dd></div>
        </dl>
        {typed && tok && blocker ? <p className="text-[12.5px] text-down" role="alert" data-ink-airdrop-problem>{blocker}</p> : null}
        {error ? <p className="text-[12.5px] text-down" role="alert">{error}</p> : null}
        {!isConnected
          ? <ConnectNetworkButton network="evm" label="Connect a wallet" fullWidth />
          : <button type="button" className="btn-primary min-h-[48px] w-full" disabled={!args || busy} onClick={send} data-ink-airdrop-send>{busy ? says ?? "Getting ready…" : "Send airdrop"}</button>}
        <p className={HINT}>
          Your wallet first approves exactly the total, then signs one transaction that pays every wallet. If any line is wrong the whole airdrop is refused and nothing is sent. A token with a transfer tax delivers each amount less that tax.
        </p>
        {done ? (
          <p className="text-[13px] text-up" role="status" data-ink-airdrop-done>
            Sent {show(done.total, done.decimals)} {done.symbol} to {done.wallets.toLocaleString("en-US")} wallets.{" "}
            <a href={inkTxUrl(cfg, done.hash)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline">View transaction <ExternalLink className="h-3.5 w-3.5" /></a>
          </p>
        ) : null}
      </section>
    </div>
  );
}
