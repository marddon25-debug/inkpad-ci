"use client";
// STARKPad's own visit count (lib/visits.ts: no cookie, nothing stored in the browser, no third party). On STARKPad's
// hosts only: one small request per page opened and one per wallet connected, sent after the page has settled.
// Renders nothing and reads nothing back.
import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useAccount } from "wagmi";
import { withBase } from "@/lib/basePath";
import { isStarkpadHost } from "@/lib/site";
import { useStarknetWallet } from "@/lib/client/starknetWallet";

const SETTLE_MS = 2_000;
const send = (body: object) => {
  fetch(withBase("/api/visit"), { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
};

function Counter() {
  const path = usePathname();
  const { address: evm } = useAccount();
  const { address: sn } = useStarknetWallet();
  const lastPath = useRef("");
  const sent = useRef(new Set<string>());
  useEffect(() => {
    if (!path || lastPath.current === path) return;
    const r = lastPath.current ? undefined : document.referrer.slice(0, 2_000) || undefined; // the arrival only
    lastPath.current = path;
    setTimeout(() => send({ p: path, r }), SETTLE_MS);
  }, [path]);
  useEffect(() => {
    for (const w of [evm, sn]) {
      if (!w || sent.current.has(w)) continue;
      sent.current.add(w);
      setTimeout(() => send({ w }), SETTLE_MS);
    }
  }, [evm, sn]);
  return null;
}

export function VisitBeacon() {
  const [on, setOn] = useState(false);
  useEffect(() => { setOn(isStarkpadHost(location.hostname) && !navigator.webdriver); }, []);
  return on ? <Counter /> : null;
}
