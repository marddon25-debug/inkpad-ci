"use client";
// A button that sends one transaction on Ink: the right network first, its words while the wallet is asked and while it lands, and
// what became of it. Done only after the receipt; while Ink has not answered it stays shut (components/inkpad/InkLate.tsx).
import { useRef, useState } from "react";
import { useAccount } from "wagmi";
import { getAddress, type Address, type Hex } from "viem";
import { loadExec } from "@/lib/client/tradeConsts";
import { inkRefused, type InkSending } from "@/lib/inkpad/sent";
import { newTrade } from "@/lib/inkpad/tradeStep";
import { inkChain } from "./inkChain";
import { useTradeStep } from "./useTradeStep";

export interface InkPressed { hash: Hex; text: string }
export function useInkPress() {
  const cfg = inkChain(), { address } = useAccount();
  const [busy, setBusy] = useState(""), [late, setLate] = useState<Hex | null>(null), [error, setError] = useState(""), [done, setDone] = useState<InkPressed | null>(null);
  const says = useTradeStep(busy !== "", "Getting ready…"), going = useRef(false);
  /** `name`: which button it is. `more`: it is the next step of something that counts its steps already. */
  async function press(name: string, job: (me: Address, tell: InkSending) => Promise<InkPressed>, more = false): Promise<boolean> {
    if (!cfg || !address || going.current) return false;
    going.current = true;
    setBusy(name); setError(""); setDone(null);
    if (!more) newTrade();
    try {
      const me = getAddress(address);
      await (await loadExec()).ensureChain(cfg.chainId);
      setDone(await job(me, { onLate: setLate }));
      return true;
    } catch (e) {
      setError(inkRefused(e) ? "Cancelled in your wallet." : (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 240));
      return false;
    } finally { going.current = false; setLate(null); setBusy(""); }
  }
  return { me: address, busy, says: says ?? "Getting ready…", late, error, done, press };
}
