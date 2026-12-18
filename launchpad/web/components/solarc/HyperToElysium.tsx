"use client";
// HyperEVM → Elysium, as HYPE. Elysium (Arbitrum Orbit) is entered through its inbox on HyperEVM: depositEth credits the
// SAME address on Elysium ~15-25 s later (a plain wallet is never aliased). Two shapes:
//   one → many: your wallet (or one generated wallet) funds one generated wallet on HyperEVM, which deposits once and
//              pays everyone on Elysium (signed here, posted to the inbox by your wallet, 50 per approval).
//   many → …:  each generated wallet deposits its own HYPE; where its recipient is another address it then sends it on
//              Elysium, all those sends posted together.
import { useState, type ReactNode } from "react";
import { formatEther, isAddress, parseEther, type Address, type Hex } from "viem";
import { bulkChain, txLink } from "@/lib/bulk/chains";
import { evmBalances, evmClient, evmGasPrice, evmNativeSend, switchEvm, viemChain, type EvmWalletInfo } from "@/lib/client/bulk";
import { DEPOSIT_GAS, STUCK_QUEUE_FIX, fundViaParent, signDeposit, walletSendOnInbox } from "@/lib/client/inbox";
import { createWalletClient, custom, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Field, Panel, Problem, Receipt, Rows, Seg, short, type Row } from "./ui";

type Gen = { label: string; address: Address; key: Hex };
const hype = (v: bigint) => Number(formatEther(v)).toLocaleString("en-US", { maximumFractionDigits: 6 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function HyperToElysium({ shape, evm, evmConnect, picked, all, onDone, routing, title = "HyperEVM → Elysium" }: {
  shape: "one-many" | "many-many" | "many-one"; evm: { info: EvmWalletInfo; address: Address } | null; evmConnect: () => ReactNode;
  picked: Gen[]; all: Gen[]; onDone: () => void;
  /** "Your wallet pays": this routing wallet carries the HYPE (the multisender's per-chain routing key, so leftovers
   *  show in "Routing wallet" and come back from there). Without it, generated wallet #1 does. */
  routing?: Gen; title?: string;
}) {
  const hyp = bulkChain("hyp"), ely = bulkChain("elysium");
  const [payer, setPayer] = useState<"mine" | string>("mine");
  const [to, setTo] = useState<"gen" | "paste">("gen");
  const [paste, setPaste] = useState("");
  const [sizing, setSizing] = useState<"same" | "all">("same");
  const [amount, setAmount] = useState("0.01");
  const [plan, setPlan] = useState<null | { legs: Array<{ from: Gen | null; to: Address; amount: bigint; deposit: bigint }>; hub: Gen | null; fund: bigint; gpH: bigint; gpE: bigint; problems: string[];
    /** your wallet pays: its HYPE already on Elysium (sent there, then posted through HyperEVM), or on HyperEVM (deposited) */
    source?: "elysium" | "hyperevm" }>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [run, setRun] = useState<{ start: number; end?: number } | null>(null);
  const senders = shape === "one-many" ? [] : picked;
  const recipients: Address[] = to === "gen" ? (shape === "many-one" ? picked.slice(0, 1) : picked).map((g) => g.address) : paste.split(/[\s,;]+/).filter((a) => isAddress(a)) as Address[];
  const rowOf = (w: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.wallet === w ? { ...r, ...patch, links: patch.links ? [...r.links, ...patch.links] : r.links } : r)));

  const review = async () => {
    setError(""); setPlan(null); setBusy("review");
    try {
      if (!recipients.length) throw new Error(to === "gen" ? "Select your EVM wallets in step 2 to receive." : "Paste Elysium addresses, one per line.");
      const [gpH, gpE] = await Promise.all([evmGasPrice(hyp), evmGasPrice(ely)]);
      const depFee = DEPOSIT_GAS * gpH, sendFee = 21_000n * gpE * 3n;
      /** what your wallet's own Elysium send costs at the fee we set (2× the gas price, no tip), plus a small margin */
      const ownSend = 21_000n * gpE * 2n + 10n ** 13n;
      const each = sizing === "same" ? parseEther(amount || "0") : 0n;
      if (sizing === "same" && each <= 0n) throw new Error("Enter an amount of HYPE.");
      const problems: string[] = [];
      if (shape === "one-many") {
        const hub = payer === "mine" ? (routing ?? all[0] ?? null) : all.find((g) => g.address === payer) ?? null;
        if (!hub) throw new Error("Generate wallets in step 2 first: one of them carries the HYPE into Elysium.");
        const n = BigInt(recipients.length);
        const onEly = (await evmBalances(ely, [hub.address])).get(hub.address.toLowerCase())?.gas ?? 0n;
        // "Split all": everything the payer holds (the hub's own HYPE on Elysium + your wallet's on Elysium, or else on
        // HyperEVM), less every fee on the way, divided evenly
        let share = each;
        if (sizing === "all") {
          let pool = onEly - sendFee * n;
          if (payer === "mine" && evm) {
            const [bE, bH] = await Promise.all([evmBalances(ely, [evm.address]), evmBalances(hyp, [evm.address])]);
            const e = bE.get(evm.address.toLowerCase())?.gas ?? 0n, h = bH.get(evm.address.toLowerCase())?.gas ?? 0n;
            const viaE = e - ownSend, viaH = h - depFee * 2n - 21_000n * gpH;
            pool += viaE >= viaH ? viaE : viaH;
          } else if (payer !== "mine") {
            pool += ((await evmBalances(hyp, [hub.address])).get(hub.address.toLowerCase())?.gas ?? 0n) - depFee;
          }
          share = pool > 0n ? pool / n : 0n;
          if (share <= 0n) throw new Error("Not enough HYPE to split after fees.");
        }
        const legs = recipients.map((r) => ({ from: hub, to: r, amount: share, deposit: 0n }));
        // what the hub must hold on Elysium; only the shortfall crosses (a stopped run's HYPE is used first)
        const need = share * n + sendFee * n;
        const fund = need > onEly ? need - onEly : 0n;
        let source: "elysium" | "hyperevm" | undefined;
        if (fund === 0n) { /* already on Elysium: nothing to bring over */ }
        else if (payer === "mine") {
          if (!evm) problems.push("Connect your EVM wallet: it holds your HYPE.");
          else {
            // HYPE you already hold ON Elysium is used first (one send there, posted through HyperEVM); else HyperEVM's
            const [onE, onH] = await Promise.all([evmBalances(ely, [evm.address]), evmBalances(hyp, [evm.address])]);
            const e = onE.get(evm.address.toLowerCase())?.gas ?? 0n, h = onH.get(evm.address.toLowerCase())?.gas ?? 0n;
            if (e >= fund + ownSend) source = "elysium";
            else if (h >= fund + depFee * 2n + 21_000n * gpH) source = "hyperevm";
            else problems.push(`Your wallet holds ${hype(e)} HYPE on Elysium and ${hype(h)} on HyperEVM; this needs about ${hype(fund + ownSend)} on Elysium (or ${hype(fund + depFee * 2n)} on HyperEVM).`);
            if (source === "elysium" && h < 200_000n * gpH) problems.push(`Keep a little HYPE on HyperEVM too (about ${hype(200_000n * gpH)}): your wallet posts the Elysium sends there.`);
          }
        } else {
          const b = (await evmBalances(hyp, [hub.address])).get(hub.address.toLowerCase());
          if (b && b.gas < fund + depFee) problems.push(`${hub.label} holds ${hype(b.gas)} HYPE on HyperEVM; this needs about ${hype(fund + depFee)}.`);
        }
        if (!evm) problems.push("Your EVM wallet also posts the Elysium payouts (one approval per 50).");
        setPlan({ legs, hub, fund, gpH, gpE, problems, source });
      } else {
        if (!senders.length) throw new Error("Select your EVM wallets in step 2: each one sends its own HYPE.");
        const bal = await evmBalances(hyp, senders.map((s) => s.address));
        const legs = senders.map((s, i) => {
          const r = recipients[shape === "many-one" ? 0 : i % recipients.length];
          const moves = r.toLowerCase() !== s.address.toLowerCase();
          const have = bal.get(s.address.toLowerCase())?.gas ?? 0n;
          const amt = sizing === "all" ? (have > depFee + (moves ? sendFee : 0n) ? have - depFee - (moves ? sendFee : 0n) : 0n) : each;
          return { from: s, to: r, amount: amt, deposit: amt + (moves ? sendFee : 0n) };
        }).filter((l) => l.amount > 0n);
        const short_ = legs.filter((l) => (bal.get(l.from!.address.toLowerCase())?.gas ?? 0n) < l.deposit + depFee).length;
        if (!legs.length) throw new Error("None of these wallets holds HYPE on HyperEVM yet.");
        if (short_) problems.push(`${short_} wallet${short_ === 1 ? "" : "s"} hold too little HYPE on HyperEVM for that amount plus gas.`);
        if (legs.some((l) => l.to.toLowerCase() !== l.from!.address.toLowerCase()) && !evm) problems.push("Connect your EVM wallet: it posts the Elysium sends (one approval per 50).");
        setPlan({ legs, hub: null, fund: 0n, gpH, gpE, problems });
      }
    } catch (e) { setError(e instanceof Error ? e.message.split("\n")[0] : String(e)); } finally { setBusy(""); }
  };

  /** Wait until every address holds at least `min` on Elysium (credits land ~15-25 s after the deposit). */
  const credited = async (want: Map<string, bigint>, onEach: (a: string) => void) => {
    const left = new Map(want);
    const until = Date.now() + 240_000;
    while (left.size && Date.now() < until) {
      await sleep(4_000);
      const b = await evmBalances(ely, [...left.keys()] as Address[]).catch(() => new Map());
      for (const [a, min] of [...left]) if ((b.get(a)?.gas ?? 0n) >= min) { left.delete(a); onEach(a); }
    }
    return left;
  };

  const go = async () => {
    const p = plan;
    if (!p) return;
    setBusy("send"); setError(""); setRun({ start: Date.now() });
    try {
      if (p.hub) {
        const hub = p.hub;
        setRows([{ wallet: hub.address, amount: hype(p.fund), state: "waiting", detail: "carries the HYPE into Elysium", links: [] },
          ...p.legs.map((l) => ({ wallet: l.to, amount: hype(l.amount), state: "waiting" as const, detail: "waiting for the HYPE to reach Elysium", links: [] }))]);
        const before = (await evmBalances(ely, [hub.address])).get(hub.address.toLowerCase())?.gas ?? 0n;
        if (p.fund === 0n) rowOf(hub.address, { state: "landed", detail: "already holds the HYPE on Elysium ✓" });
        else if (payer === "mine" && p.source === "elysium") {
          // your wallet sends on Elysium (UniPad's RPC, our fee), the relay hands back the inbox call, your wallet posts it
          // on HyperEVM; lib/client/inbox.ts walletSendOnInbox explains a wallet's stuck queue if it never lands
          await walletSendOnInbox({ chain: ely, parent: hyp, provider: evm!.info.provider, from: evm!.address, switchTo: (c) => switchEvm(evm!.info, c), chainOf: viemChain,
            tx: { to: hub.address, value: p.fund, gas: 21_000n }, gasPrice: p.gpE,
            waitReceipt: async () => { /* the hub's credit is awaited below */ },
            onStep: (text, link) => rowOf(hub.address, { state: "sent", detail: text, ...(link ? { links: [link] } : {}) }) });
        }
        else if (payer === "mine") {
          await fundViaParent({
            chain: ely, parent: hyp, target: hub, amount: p.fund, gasPrice: p.gpH,
            walletSend: async (c, a, v) => { await switchEvm(evm!.info, c); return createWalletClient({ account: evm!.address, chain: viemChain(c), transport: custom(evm!.info.provider) }).sendTransaction({ to: a, value: v } as never); },
            waitParent: async (h) => { for (let i = 0; i < 60; i++) { const r = await evmClient(hyp).getTransactionReceipt({ hash: h }).catch(() => null); if (r) { if (r.status !== "success") throw new Error("HyperEVM transaction reverted"); return; } await sleep(2_000); } },
            keyClient: (key) => createWalletClient({ account: privateKeyToAccount(key), chain: viemChain(hyp), transport: http(hyp.rpc) }) as never,
            onStep: (text, hash) => rowOf(hub.address, { state: "sent", detail: text, ...(hash ? { links: [{ label: "HyperEVM", href: txLink(hyp, hash) }] } : {}) }),
          });
        } else {
          const raw = await signDeposit({ parentChainId: hyp.chainId!, inbox: ely.inbox!.address, key: hub.key, value: p.fund, gasPrice: p.gpH, nonce: await evmClient(hyp).getTransactionCount({ address: hub.address }) });
          const h = await evmClient(hyp).sendRawTransaction({ serializedTransaction: raw });
          rowOf(hub.address, { state: "sent", detail: "deposited on HyperEVM, crossing to Elysium (~20 s)", links: [{ label: "HyperEVM deposit", href: txLink(hyp, h) }] });
        }
        const late = p.fund === 0n ? new Map() : await credited(new Map([[hub.address.toLowerCase(), before + p.fund]]), () => rowOf(hub.address, { state: "landed", detail: "on Elysium ✓" }));
        if (late.size) { rowOf(hub.address, { state: "failed", detail: p.source === "elysium" ? "not delivered: your HYPE is still on Elysium" : "not credited on Elysium yet after 4 minutes" }); throw new Error(p.source === "elysium" ? `Not delivered: your HYPE is still on Elysium. Nothing was paid out. ${STUCK_QUEUE_FIX}` : "The deposit has not reached Elysium after 4 minutes; nothing was paid out yet."); }
        const { evmSendMany } = await import("@/lib/client/bulk");
        await evmSendMany(ely, hub.key, p.legs.map((l) => ({ to: l.to, usdc: 0n, gasWei: l.amount })), p.gpE, {
          sent: (i) => rowOf(p.legs[i].to, { state: "sent", detail: "signed · posting through HyperEVM" }),
          done: (i, err) => rowOf(p.legs[i].to, err ? { state: "failed", detail: err } : { state: "landed", detail: "on Elysium ✓" }),
        });
      } else {
        setRows(p.legs.map((l) => ({ wallet: l.from!.address, amount: hype(l.amount), state: "waiting" as const, detail: `→ ${short(l.to)} on Elysium`, links: [] })));
        // 1) every wallet deposits its own HYPE: signed here, sent 20 at a time (HyperEVM's RPC allows ~100 calls/min)
        const hc = evmClient(hyp);
        const before = await evmBalances(ely, p.legs.map((l) => l.from!.address));
        for (let i = 0; i < p.legs.length; i += 20) {
          await Promise.all(p.legs.slice(i, i + 20).map(async (l) => {
            try {
              const raw = await signDeposit({ parentChainId: hyp.chainId!, inbox: ely.inbox!.address, key: l.from!.key, value: l.deposit, gasPrice: p.gpH, nonce: await hc.getTransactionCount({ address: l.from!.address }) });
              const h = await hc.sendRawTransaction({ serializedTransaction: raw });
              rowOf(l.from!.address, { state: "sent", detail: "deposited · crossing to Elysium (~20 s)", links: [{ label: "HyperEVM deposit", href: txLink(hyp, h) }] });
            } catch (e) { rowOf(l.from!.address, { state: "failed", detail: `deposit not sent: ${e instanceof Error ? e.message.split("\n")[0] : e}` }); l.deposit = 0n; }
          }));
          if (i + 20 < p.legs.length) await sleep(1_500);
        }
        const live = p.legs.filter((l) => l.deposit > 0n);
        const want = new Map(live.map((l) => [l.from!.address.toLowerCase(), (before.get(l.from!.address.toLowerCase())?.gas ?? 0n) + l.deposit]));
        const stays = (l: (typeof live)[number]) => l.to.toLowerCase() === l.from!.address.toLowerCase();
        const late = await credited(want, (a) => { const l = live.find((x) => x.from!.address.toLowerCase() === a); if (l && stays(l)) rowOf(l.from!.address, { state: "landed", detail: "on Elysium ✓" }); else rowOf(a, { detail: "on Elysium · sending on" }); });
        for (const a of late.keys()) rowOf(a, { state: "sent", detail: "deposit still crossing after 4 min (safe; send it on later)" });
        // 2) wallets whose recipient is another address send it on Elysium, all together (posted 50 per approval)
        await Promise.all(live.filter((l) => !stays(l) && !late.has(l.from!.address.toLowerCase())).map(async (l) => {
          try { await evmNativeSend(ely, l.from!.key, l.to, l.amount, p.gpE); rowOf(l.from!.address, { state: "landed", detail: `on Elysium ✓ → ${short(l.to)}` }); }
          catch (e) { rowOf(l.from!.address, { state: "failed", detail: `on Elysium, not sent on: ${e instanceof Error ? e.message.split("\n")[0] : e}` }); }
        }));
      }
    } catch (e) { setError(e instanceof Error ? e.message.split("\n")[0] : String(e)); } finally { setBusy(""); setRun((r) => (r ? { ...r, end: Date.now() } : r)); onDone(); }
  };

  const total = plan ? plan.legs.reduce((s, l) => s + l.amount, 0n) : 0n;
  return (
    <>
      <Panel step={4} title={title} sub="HYPE enters Elysium through its inbox on HyperEVM and arrives at the same address about 20 seconds later.">
        {shape === "one-many" && (
          <Field label="Who pays (on HyperEVM)">
            <select className="input" value={payer} onChange={(e) => { setPayer(e.target.value); setPlan(null); }}>
              <option value="mine">{evm ? `My ${evm.info.name}` : "My EVM wallet"} (through {routing ? `routing wallet ${short(routing.address)}` : `generated wallet ${all[0] ? short(all[0].address) : ""}`})</option>
              {all.map((g) => <option key={g.address} value={g.address}>Generated wallet {g.label} · {short(g.address)}</option>)}
            </select>
          </Field>
        )}
        {(payer === "mine" || shape !== "one-many") && !evm && evmConnect()}
        <Field label="To (on Elysium)">
          <Seg value={to} onChange={(v) => { setTo(v); setPlan(null); }} options={[["gen", shape === "many-one" ? "My first wallet" : `My wallets (${picked.length})`], ["paste", "Paste addresses"]]} />
        </Field>
        {to === "paste" && <textarea className="input h-24 font-mono text-[12px]" value={paste} onChange={(e) => { setPaste(e.target.value); setPlan(null); }} placeholder="0x… addresses on Elysium, one per line" />}
        {shape !== "one-many" && to === "gen" && <p className="text-[12px] text-mut">Wallet #1 → recipient #1 and so on; a wallet that is its own recipient just deposits.</p>}
        <Field label="Amount">
          <Seg value={sizing} onChange={(v) => { setSizing(v); setPlan(null); }} options={[["same", "Same each"], shape === "one-many" ? ["all", "Split all my HYPE"] as const : ["all", "Everything"] as const]} />
        </Field>
        {sizing === "same" && <Field label="Each receives (HYPE)"><input className="input" inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value); setPlan(null); }} /></Field>}
        <button type="button" className="btn-ghost w-full" disabled={!!busy} onClick={() => void review()}>{busy === "review" ? "Checking…" : "Review HyperEVM → Elysium"}</button>
        {plan && (
          <Receipt
            lines={[
              [plan.source === "elysium" ? "Step 1 · Elysium" : "Step 1 · HyperEVM", plan.hub ? (plan.fund === 0n ? `none: ${short(plan.hub.address)} already holds it on Elysium` : plan.source === "elysium" ? `your wallet sends ${hype(plan.fund)} HYPE to ${short(plan.hub.address)} on Elysium (1 approval + 1 HyperEVM post)` : `${payer === "mine" ? `your wallet: ${hype(plan.fund + DEPOSIT_GAS * plan.gpH * 2n)} HYPE → ` : ""}${short(plan.hub.address)}, which deposits ${hype(plan.fund)} HYPE into Elysium`) : `${plan.legs.length} wallet${plan.legs.length === 1 ? "" : "s"} each deposit into Elysium`],
              ["Step 2 · Elysium", plan.hub ? `${short(plan.hub.address)} pays ${plan.legs.length} wallet${plan.legs.length === 1 ? "" : "s"}` : `${plan.legs.filter((l) => l.to.toLowerCase() !== l.from!.address.toLowerCase()).length} send it on to another address`],
              ["Your approvals", plan.hub ? `${payer === "mine" && plan.fund > 0n ? 1 : 0} on HyperEVM + ${Math.ceil(plan.legs.length / 50)} inbox post${plan.legs.length > 50 ? "s" : ""}` : `${Math.ceil(plan.legs.filter((l) => l.to.toLowerCase() !== l.from!.address.toLowerCase()).length / 50)} inbox post(s)`],
              ["UniPad fee", "none"],
            ]}
            total={["Recipients receive", `${hype(total)} HYPE`]}
            notes={["HyperEVM gas is paid in HYPE by the wallet that deposits; Elysium sends cost a fraction of a cent."]}
            problems={plan.problems}
            action={<button type="button" className="btn-primary btn-lg w-full" disabled={!!busy || plan.problems.length > 0} onClick={() => void go()}>{busy === "send" ? "Sending…" : `Send ${hype(total)} HYPE to Elysium`}</button>} />
        )}
        <Problem text={error} />
      </Panel>
      {rows.length > 0 && <Rows rows={rows} title="Progress" unit="HYPE" since={run?.start} until={run?.end} live={busy === "send"} />}
    </>
  );
}
