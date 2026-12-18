"use client";
import { useEffect, useState } from "react";
import { disablePush, enablePush, pushEnabled, pushSupported } from "@/lib/client/push";
import { conditionErrorText } from "@/lib/client/conditions";
import { useToast } from "@/components/Toast";
import { Bell } from "@/components/icons";

/** "Browser alerts" switch for watched-order triggers (works with the tab closed). */
export function PushToggle({ maker }: { maker: string }) {
  const toast = useToast();
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let dead = false;
    pushEnabled().then((v) => { if (!dead) setOn(v); }).catch(() => { if (!dead) setOn(false); });
    return () => { dead = true; };
  }, [maker]);
  if (!pushSupported()) return <p className="text-[11px] text-mut">This browser can&apos;t show push alerts; you&apos;ll still see in-app alerts while UniPad is open.</p>;
  async function flip() {
    setBusy(true);
    try {
      if (on) { await disablePush(maker); setOn(false); toast({ kind: "info", text: "Browser alerts off." }); }
      else { await enablePush(maker); setOn(true); toast({ kind: "ok", text: "Browser alerts on: you'll be notified when an order triggers." }); }
    } catch (e) {
      toast({ kind: "err", text: conditionErrorText(e) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <button type="button" className="btn-ghost btn-sm inline-flex items-center gap-1.5 text-[12px]" disabled={busy || on === null} aria-pressed={!!on} onClick={() => void flip()}>
      <Bell size={12} /> {busy ? "…" : on ? "Browser alerts on" : "Turn on browser alerts"}
    </button>
  );
}
