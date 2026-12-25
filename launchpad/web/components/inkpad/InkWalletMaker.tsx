"use client";
// New wallets with their keys, for the airdrop of a launch (owner 2026-12-23: "i can generate wallets with their keys, but only for
// this wallet"). It works with INK Launcher's own wallet and no other.
//
// The page is a document of its own, like the Bundler (lib/inkpad/ownPage.ts): it may send nothing but to this site and to Ink's nodes,
// and the keys are gone with it. The launch form gets the addresses alone (lib/inkpad/made.ts), and only after the keys were saved:
// tokens that go to a wallet whose key nobody has are lost. What these wallets are is said here too: one person's, not other holders.
// Tested in scripts/inkpad-maker.test.mjs.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { INK_DEV_WALLET } from "@/lib/inkpad/devShare";
import { inkCopy } from "@/lib/inkpad/copy";
import { INK_MADE_NOTICE } from "@/lib/inkpad/groupBuy";
import { inkGiveMade, inkMadeWaits } from "@/lib/inkpad/made";
import { INK_MAKE_MAX, inkKeysFile, inkMakeWallets } from "@/lib/inkpad/makeWallets";
import { inkDeskLoaded } from "@/lib/inkpad/ownPage";
import type { OwnWallet } from "@/lib/inkpad/ownWallets";
import { INKPAD } from "@/lib/inkpad/site";

/** An open page that nobody touches lets go of the keys after this long. */
const IDLE_MS = 30 * 60_000;
const NOWHERE = { file: false, clip: false, gone: false };
const USED = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"], HOW = { passive: true, capture: true };
const LABEL = "block text-[12.5px] font-medium text-fg/90", NOTE = "text-[12.5px] leading-relaxed text-mut";
const some = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "wallet" : "wallets"}`;

export function InkWalletMaker() {
  // (never inside the document of another page, whichever way led here)
  useLayoutEffect(() => { if (!inkDeskLoaded()) window.location.reload(); }, []);
  const { address, isConnected } = useAccount(), ours = address?.toLowerCase() === INK_DEV_WALLET.toLowerCase();
  const [typed, setTyped] = useState("20"), [made, setMade] = useState<OwnWallet[]>([]), [step, setStep] = useState<number | null>(null);
  // `kept`: where the keys are besides this page: in a file; on the clipboard, which the next thing that is copied takes away from them;
  // or on it before, and it was cleared on purpose. `given`: the addresses wait for the launch form, or one that is open has taken them
  const [kept, setKept] = useState(NOWHERE), [given, setGiven] = useState<"" | "waits" | "taken">(""), [said, setSaid] = useState(""), safe = kept.file || kept.clip || kept.gone;
  const run = useRef(0), touched = useRef(0), n = made.length, want = Math.floor(Number(typed)), right = want >= 1 && want <= INK_MAKE_MAX;
  const drop = useCallback((why = "") => { run.current++; setMade([]); setStep(null); setKept(NOWHERE); setGiven(""); setSaid(why); }, []);

  // the keys belong to the wallet they were made for, and to this page while somebody is at it
  useEffect(() => { drop(); }, [address, drop]);
  // (on the airdrop's list, and nowhere but here any more: then this page does not let go of them by itself)
  const last = !!given && !safe, open = useRef(false), only = useRef(false);
  open.current = n > 0; only.current = last;
  useEffect(() => {
    const used = () => { touched.current = Date.now(); }, left = () => { if (open.current) drop(); };
    const look = () => { if (open.current && !only.current && Date.now() - touched.current > IDLE_MS) drop("Cleared: nobody touched this page for 30 minutes."); };
    for (const w of USED) window.addEventListener(w, used, HOW);
    document.addEventListener("visibilitychange", look); window.addEventListener("pagehide", left);
    const t = setInterval(look, 30_000);
    return () => { for (const w of USED) window.removeEventListener(w, used, HOW); document.removeEventListener("visibilitychange", look); window.removeEventListener("pagehide", left); clearInterval(t); };
  }, [drop]);
  // (the browser asks before it closes the page, until somebody has said that the keys are safe: the file may not have come)
  const unsaved = n > 0 && (!given || last);
  useEffect(() => {
    if (!unsaved) return;
    const ask = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [unsaved]);

  useEffect(() => {
    if (given !== "waits") return;
    const look = () => { if (!inkMadeWaits()) setGiven("taken"); };
    window.addEventListener("storage", look);
    return () => window.removeEventListener("storage", look);
  }, [given]);

  const make = async () => {
    if (!ours || !right || step !== null || last) return;
    drop();
    const turn = run.current;
    setStep(0); touched.current = Date.now();
    try {
      const ws = await inkMakeWallets(want, (k) => { if (turn === run.current) setStep(k); }, () => turn === run.current);
      if (ws && turn === run.current) { touched.current = Date.now(); setMade(ws); setStep(null); }
    } catch (e) { if (turn === run.current) drop((e as Error).message); }
  };
  const save = () => {
    const url = URL.createObjectURL(new Blob([inkKeysFile(made)], { type: "text/csv" })), a = document.createElement("a");
    a.href = url; a.download = `ink-wallets-${n}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000); // (an iPhone asks first: the file must still be there when the answer comes)
    setKept((k) => ({ ...k, file: true })); setSaid("");
  };
  const copyKeys = async () => { const ok = await inkCopy(inkKeysFile(made)); if (ok) setKept((k) => ({ ...k, clip: true })); setSaid(ok ? "" : "Your browser did not allow it. Save the file instead."); };
  const clear = () => void Promise.resolve().then(() => navigator.clipboard.writeText("")).then(() => { setKept((k) => ({ ...k, clip: false, gone: true })); setSaid(""); }, () => setSaid("Your browser did not allow it. Copy any other text instead."));
  const give = () => { const ok = !!address && inkGiveMade(address, made.map((w) => w.address)); setGiven(ok ? "waits" : ""); setSaid(ok ? "" : "Your browser did not allow it. Copy the addresses instead."); };
  const copyList = async () => {
    const ok = await inkCopy(made.map((w) => w.address).join("\n")), over = ok && kept.clip;
    if (over) setKept((k) => ({ ...k, clip: false })); // (they took the place of the keys)
    setSaid(ok ? `Copied ${n === 1 ? "1 address" : `${n.toLocaleString("en-US")} addresses`}.${over && !kept.file && !kept.gone ? " The keys are not on your clipboard any more: save them now." : ""}` : "Your browser did not allow it.");
  };

  if (!isConnected) return <section className="card p-5"><ConnectNetworkButton network="evm" label="Connect a wallet" fullWidth /></section>;
  if (!ours) return <p className="card p-5 text-[14px] text-fg" role="status" data-ink-maker-off>This page works with {INKPAD.name}&apos;s own wallet only.</p>;
  return (
    <div className="space-y-5" data-ink-maker>
      <section className="card space-y-4 p-5" aria-label="How many">
        <label className="block sm:max-w-xs"><span className={LABEL}>How many wallets</span>
          <input className="input mt-1 w-full" inputMode="numeric" autoComplete="off" value={typed} readOnly={step !== null} onChange={(e) => setTyped(e.target.value.replace(/\D/g, "").slice(0, 4))} data-ink-maker-many />
          <span className="mt-1 block text-[11.5px] leading-relaxed text-mut">{typed && !right ? `1 to ${INK_MAKE_MAX}.` : `Up to ${INK_MAKE_MAX}, made by this browser.`}</span>
        </label>
        <button type="button" className={`${n ? "btn-ghost" : "btn-primary"} min-h-[48px] w-full`} disabled={!right || step !== null || last} onClick={() => void make()} data-ink-maker-make>
          {last ? "Save the keys first" : step !== null ? `Making ${step} of ${want}…` : n ? `Make ${some(want || 0)} instead` : right ? `Make ${some(want)}` : "Make wallets"}
        </button>
        <p className="text-[12.5px] leading-relaxed text-warn" data-ink-maker-notice>These will be your own wallets, not other holders, and everybody can see on {INKPAD.chainLabel} who paid them. {INK_MADE_NOTICE}</p>
      </section>

      {n ? (
        <section className="card space-y-4 p-5" aria-label="The new wallets">
          <h2 className="text-[15px] font-semibold text-fg" data-ink-maker-made={n}>{some(n)}, ready</h2>
          <ol className="max-h-[220px] space-y-1 overflow-y-auto rounded-xl bg-black/20 px-3 py-2.5 font-mono text-[11.5px] text-fg/90" data-ink-maker-list>
            {made.map((w, i) => <li key={w.address} className="flex gap-3"><span className="w-7 shrink-0 text-right text-mut">{i + 1}</span><span className="min-w-0 break-all">{w.address}</span></li>)}
          </ol>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={`${safe ? "btn-ghost" : "btn-primary"} min-h-[44px] px-5 text-[14px]`} onClick={save} data-ink-maker-save>Save the keys</button>
            <button type="button" className="ink-pick px-4" onClick={() => void copyKeys()} data-ink-maker-copy>Copy the keys</button>
            {kept.clip ? <button type="button" className="ink-pick px-4" onClick={clear} data-ink-maker-clear>Clear the clipboard</button> : null}
          </div>
          <p className={NOTE}>Whoever has the keys has the wallets, and lost keys cannot be brought back. Later the Bundler&apos;s import box reads this file.</p>
          <div className="flex flex-wrap items-center gap-2 border-t border-white/[0.08] pt-4">
            {given
              ? <><p className="w-full text-[13px] font-semibold text-up" role="status" data-ink-maker-given={given}>{given === "taken" ? `${some(n)} added to the airdrop in your other tab.` : `${some(n)} ready for the airdrop on the launch page.`}</p>
                {given === "taken" ? null : <Link href={`${INKPAD.home}/launch`} prefetch={false} className="btn-primary min-h-[44px] px-5 text-[14px]">Open the launch page</Link>}</>
              : <button type="button" className="btn-primary min-h-[44px] px-5 text-[14px]" disabled={!safe} onClick={give} data-ink-maker-give>{safe ? `${kept.file ? "I have the file" : "I saved the keys"}: add ${some(n)} to the airdrop` : "Save the keys first"}</button>}
            {safe ? <button type="button" className="ink-pick px-4" onClick={() => void copyList()} data-ink-maker-addresses>Copy the addresses</button> : null}
          </div>
        </section>
      ) : null}
      {said ? <p className={NOTE} role="status" data-ink-maker-said>{said}</p> : null}
    </div>
  );
}
