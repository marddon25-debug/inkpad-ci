"use client";
// Friends lending pool (lib/starknet/friendsLend.ts, cairo/friends_lend): pick a token, then Borrow (lock USDC at the
// owner's price), Repay (get the USDC back), Supply or Withdraw. One amount box, one button, one transaction each.
// The owner also sees the friends list, price and pause controls. Figures come only from chain reads; a change shows
// only after its transaction's receipt landed; unknown values read "-".
import { useState } from "react";
import { useToast } from "@/components/Toast";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { executeStarknet } from "@/lib/client/communityWallets";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { decimalToRawExact, fmtUnits, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { voyager } from "@/lib/starknet/constants";
import type { SnCall } from "@/lib/starknet/encode";
import { borrowCalls, repayCalls, setBorrowPausedCall, setFriendCall, setPriceCall, supplyCalls, usdcBack, usdcFor, withdrawCalls } from "@/lib/starknet/friendsLend";
import type { LendTokenRow, LendView } from "@/lib/server/starknet/friendsLend";

type Mode = "borrow" | "repay" | "supply" | "withdraw";
const MODES: { key: Mode; label: string }[] = [
  { key: "borrow", label: "Borrow" },
  { key: "repay", label: "Repay" },
  { key: "supply", label: "Supply" },
  { key: "withdraw", label: "Withdraw" },
];
const usd = (raw: bigint | string) => `${fmtUnits(raw, 6, 2)} USDC`;
const min = (a: bigint, b: bigint) => (a < b ? a : b);

export function LendPanel() {
  const toast = useToast();
  const { conn, address } = useStarknetWallet();
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<{ hash: string; text: string } | null>(null);
  const [pick, setPick] = useState("");
  const [mode, setMode] = useState<Mode>("borrow");
  const [amount, setAmount] = useState("");
  const q = usePoll<{ view: LendView }>(withBase(`/api/starknet/lend?r=${bump}${address ? `&account=${address}` : ""}${bump ? "&fresh=1" : ""}`), { every: 30_000 });
  const v = q.data?.view;

  async function send(label: string, calls: SnCall[], ok: string) {
    if (!conn || busy) return;
    setBusy(label);
    try {
      const hash = await executeStarknet(conn, calls);
      const r = await waitStarknetTx(hash);
      if (r.state === "succeeded") {
        setDone({ hash, text: ok });
        toast({ kind: "ok", text: ok });
        setAmount("");
        setBump((b) => b + 1);
      } else if (r.state === "reverted") toast({ kind: "err", text: `Reverted${r.reason ? `: ${r.reason}` : ""}. Nothing changed.` });
      else toast({ kind: "info", text: `Still pending: ${voyager("tx", hash)}` });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /rejected in your wallet|abort/i.test(m) ? "Cancelled." : m });
    } finally {
      setBusy(null);
    }
  }

  if (!v) return <div aria-busy="true" aria-label="Loading" className="skeleton h-64 w-full rounded-2xl" />;
  if (!v.enabled) return <p className="glass p-4 text-sm text-mut">The lending pool is not open yet.</p>;
  if (!v.tokens.length) return (
    <div className="space-y-3">
      <p className="glass p-4 text-sm text-mut">No tokens in the pool yet.</p>
      {v.account?.isOwner && <OwnerBox v={v} busy={busy} send={send} />}
    </div>
  );

  const t: LendTokenRow = v.tokens.find((x) => x.address === pick) ?? v.tokens[0];
  const price = BigInt(t.price), unit = BigInt(t.unit);
  const available = BigInt(t.totalSupplied) - BigInt(t.totalBorrowed);
  const mine = t.mine;
  const debt = mine ? BigInt(mine.debt) : 0n, locked = mine ? BigInt(mine.locked) : 0n, supplied = mine ? BigInt(mine.supplied) : 0n;
  const wallet = mine?.balance != null ? BigInt(mine.balance) : null;
  const usdcBal = v.account?.usdcBalance != null ? BigInt(v.account.usdcBalance) : null;
  const friend = !!v.account?.isFriend;
  const raw = decimalToRawExact(amount, t.decimals);
  const amt = raw && raw > 0n ? raw : null;
  const tok = (x: bigint | string) => `${fmtUnits(x, t.decimals, 4)} ${t.symbol}`;

  // the most the box can take in each mode; null = unknown
  const affordable = usdcBal !== null && price > 0n ? (usdcBal * unit) / price : null;
  const max: bigint | null =
    mode === "borrow" ? (affordable === null ? null : min(available, affordable))
    : mode === "repay" ? (wallet === null ? null : min(debt, wallet))
    : mode === "supply" ? wallet
    : min(supplied, available);

  const lock = amt ? usdcFor(amt, price, unit) : 0n;
  const back = amt ? usdcBack(locked, amt, debt) : 0n;
  let block: string | null = null;
  if (!conn) block = "Connect a wallet";
  else if (!amt) block = "Enter an amount";
  else if (mode === "borrow") {
    if (!friend) block = "Your wallet is not on the friends list";
    else if (v.borrowPaused) block = "Borrowing is paused";
    else if (price === 0n) block = "Borrowing is closed for this token";
    else if (amt > available) block = `Only ${tok(available)} in the pool`;
    else if (usdcBal !== null && lock > usdcBal) block = `You need ${usd(lock)}`;
  } else if (mode === "repay") {
    if (debt === 0n) block = "Nothing to repay";
    else if (amt > debt) block = `You owe ${tok(debt)}`;
    else if (wallet !== null && amt > wallet) block = `You hold ${tok(wallet)}`;
  } else if (mode === "supply") {
    if (!friend) block = "Your wallet is not on the friends list";
    else if (wallet !== null && amt > wallet) block = `You hold ${tok(wallet)}`;
  } else {
    if (amt > supplied) block = `You supplied ${tok(supplied)}`;
    else if (amt > available) block = `Only ${tok(available)} is not lent out right now`;
  }

  function go() {
    if (!amt || block) return;
    try {
      if (mode === "borrow") void send("go", borrowCalls({ lend: v!.lend, usdc: v!.usdc, token: t.address, amount: amt, price, unit }), `Borrowed ${tok(amt)}, locked ${usd(lock)}`);
      else if (mode === "repay") void send("go", repayCalls({ lend: v!.lend, token: t.address, amount: amt, debt }), `Repaid ${tok(amt)}, ${usd(back)} back in your wallet`);
      else if (mode === "supply") void send("go", supplyCalls({ lend: v!.lend, token: t.address, amount: amt }), `Supplied ${tok(amt)}`);
      else void send("go", withdrawCalls({ lend: v!.lend, token: t.address, amount: amt }), `Withdrew ${tok(amt)}`);
    } catch (e) {
      toast({ kind: "err", text: e instanceof Error ? e.message : "Could not build the transaction" });
    }
  }

  const note =
    mode === "borrow" ? (amt ? `You lock ${usd(lock)}. Repay ${tok(amt)} any time and get all of it back. No interest.` : `1 ${t.symbol} locks ${price > 0n ? usd(price) : "-"}. Repay the same amount to get it back. No interest.`)
    : mode === "repay" ? (amt && debt > 0n ? `You get ${usd(back)} back.` : `You owe ${tok(debt)} with ${usd(locked)} locked.`)
    : mode === "supply" ? "Friends can borrow what you supply. You can take back whatever is not lent out."
    : `You supplied ${tok(supplied)}. ${tok(min(supplied, available))} can come out now.`;

  return (
    <div className="space-y-3" data-testid="sn-lend">
      {!conn && <StarknetConnect />}
      {conn && v.account && !friend && <p className="glass p-3 text-xs text-mut">This wallet is not on the friends list. Ask the owner to add it. You can still repay and withdraw.</p>}

      <div className="glass p-4 text-xs">
        {v.tokens.length > 1 && (
          <div className="mb-3 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Token">
            {v.tokens.map((x) => (
              <button key={x.address} type="button" role="radio" aria-checked={x.address === t.address} onClick={() => { setPick(x.address); setAmount(""); }} className={`min-h-[40px] rounded-lg border px-3 py-1 text-sm ${x.address === t.address ? "border-acc text-acc" : "border-white/15 text-mut"}`}>{x.symbol}</button>
            ))}
          </div>
        )}
        <dl className="mb-3 grid grid-cols-2 gap-x-3 gap-y-1.5">
          <dt className="text-mut">In the pool now</dt><dd className="num text-right">{tok(available)}</dd>
          <dt className="text-mut">Lent out</dt><dd className="num text-right">{tok(t.totalBorrowed)}</dd>
          <dt className="text-mut">USDC locked</dt><dd className="num text-right">{usd(t.usdcLocked)}</dd>
          <dt className="text-mut">Price to borrow</dt><dd className="num text-right">{price > 0n ? `${fmtUnits(price, 6, 6)} USDC` : "Closed"}</dd>
        </dl>

        <div className="mb-3 grid grid-cols-4 gap-1.5" role="tablist" aria-label="Action">
          {MODES.map((m) => (
            <button key={m.key} type="button" role="tab" aria-selected={mode === m.key} onClick={() => { setMode(m.key); setAmount(""); }} className={`min-h-[40px] rounded-lg border py-1 text-xs font-semibold ${mode === m.key ? "border-acc text-acc" : "border-white/15 text-mut"}`}>{m.label}</button>
          ))}
        </div>

        <div className="mb-1 flex items-baseline justify-between">
          <label className="text-mut" htmlFor="sn-lend-amount">Amount ({t.symbol})</label>
          <button type="button" disabled={max === null || max <= 0n} onClick={() => max !== null && setAmount(rawToDecimal(max, t.decimals))} className="min-h-[32px] text-acc disabled:opacity-40">Max {max === null ? "-" : fmtUnits(max, t.decimals, 4)}</button>
        </div>
        <input id="sn-lend-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" className="num mb-2 w-full rounded-lg border border-white/15 bg-transparent px-2.5 py-2.5 text-base" />
        <p className="num mb-3 text-mut">{note}</p>
        <button type="button" disabled={!!block || !!busy} onClick={go} className="min-h-[48px] w-full rounded-xl bg-acc py-2 text-sm font-bold text-black disabled:opacity-50">
          {busy === "go" ? "Confirm in your wallet…" : block ?? `${MODES.find((m) => m.key === mode)!.label} · 1 transaction`}
        </button>
        {done && (
          <p className="mt-2 text-[#3ee08f]">
            {done.text}. <a href={voyager("tx", done.hash)} target="_blank" rel="noreferrer" className="underline">View transaction</a>
          </p>
        )}
      </div>

      {address && (
        <div className="glass p-4 text-xs">
          <span className="text-sm font-semibold">My position</span>
          <ul className="mt-2 space-y-2">
            {v.tokens.filter((x) => x.mine && (BigInt(x.mine.debt) > 0n || BigInt(x.mine.supplied) > 0n)).map((x) => (
              <li key={x.address} className="num rounded-xl border border-white/10 p-2.5">
                <div className="font-semibold">{x.symbol}</div>
                {BigInt(x.mine!.debt) > 0n && <div className="text-mut">Owe {fmtUnits(x.mine!.debt, x.decimals, 4)} {x.symbol} · {usd(x.mine!.locked)} locked</div>}
                {BigInt(x.mine!.supplied) > 0n && <div className="text-mut">Supplied {fmtUnits(x.mine!.supplied, x.decimals, 4)} {x.symbol}</div>}
              </li>
            ))}
            {!v.tokens.some((x) => x.mine && (BigInt(x.mine.debt) > 0n || BigInt(x.mine.supplied) > 0n)) && <li className="text-mut">{v.tokens.every((x) => x.mine) ? "Nothing yet." : "-"}</li>}
          </ul>
        </div>
      )}

      {v.account?.isOwner && <OwnerBox v={v} busy={busy} send={send} />}
      <p className="px-1 text-[11px] text-mut">
        No interest, no liquidation, no due date. Nobody can take your locked USDC, not even the owner.{" "}
        <a href={voyager("contract", v.lend)} target="_blank" rel="noreferrer" className="underline">Contract</a>
      </p>
    </div>
  );
}

/** The owner's controls: friends list, a token's price (which also lists it), pause new borrowing. */
function OwnerBox({ v, busy, send }: { v: LendView; busy: string | null; send: (label: string, calls: SnCall[], ok: string) => Promise<void> }) {
  const toast = useToast();
  const [friend, setFriend] = useState("");
  const [token, setToken] = useState("");
  const [price, setPrice] = useState("");
  const run = (label: string, build: () => SnCall, ok: string) => {
    try {
      void send(label, [build()], ok);
    } catch (e) {
      toast({ kind: "err", text: e instanceof Error ? e.message : "Check the fields" });
    }
  };
  const priceRaw = decimalToRawExact(price, 6);
  const box = "num w-full rounded-lg border border-white/15 bg-transparent px-2.5 py-2 text-sm";
  const btn = "min-h-[40px] flex-1 rounded-lg border border-white/20 py-1.5 text-xs font-semibold disabled:opacity-50";
  return (
    <details className="glass p-4 text-xs" data-testid="sn-lend-owner">
      <summary className="cursor-pointer text-sm font-semibold">Owner controls</summary>
      <div className="mt-3 space-y-4">
        <div>
          <label className="mb-1 block text-mut" htmlFor="sn-lend-friend">Friend's wallet</label>
          <input id="sn-lend-friend" value={friend} onChange={(e) => setFriend(e.target.value)} placeholder="0x…" className={box} />
          <div className="mt-2 flex gap-2">
            <button type="button" disabled={!!busy || !friend} onClick={() => run("friend", () => setFriendCall(friend, true, v.lend), "Friend added")} className={btn}>Add friend</button>
            <button type="button" disabled={!!busy || !friend} onClick={() => run("friend", () => setFriendCall(friend, false, v.lend), "Friend removed")} className={btn}>Remove</button>
          </div>
        </div>
        <div>
          <label className="mb-1 block text-mut" htmlFor="sn-lend-token">Token address (a new one gets listed)</label>
          <input id="sn-lend-token" value={token} onChange={(e) => setToken(e.target.value)} placeholder="0x…" list="sn-lend-tokens" className={box} />
          <datalist id="sn-lend-tokens">{v.tokens.map((x) => <option key={x.address} value={x.address}>{x.symbol}</option>)}</datalist>
          <label className="mb-1 mt-2 block text-mut" htmlFor="sn-lend-price">USDC locked per 1 token (0 closes borrowing)</label>
          <input id="sn-lend-price" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0.02" className={box} />
          <p className="mt-1 text-mut">New loans only. Open loans keep the USDC they locked.</p>
          <button type="button" disabled={!!busy || !token || priceRaw === null} onClick={() => run("price", () => setPriceCall(token, priceRaw!, v.lend), "Price set")} className={`${btn} mt-2 w-full`}>Set price</button>
        </div>
        <button type="button" disabled={!!busy} onClick={() => run("pause", () => setBorrowPausedCall(!v.borrowPaused, v.lend), v.borrowPaused ? "Borrowing is open" : "Borrowing is paused")} className={`${btn} w-full`}>
          {v.borrowPaused ? "Open borrowing again" : "Pause new borrowing"}
        </button>
        <p className="text-mut">Pause stops new loans only. Repay and withdraw always work.</p>
      </div>
    </details>
  );
}
