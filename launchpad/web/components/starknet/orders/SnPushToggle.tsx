"use client";
// "Browser alerts" for Starknet advanced orders: the same push channel as Arc's orders (/api/push), proved by the
// wallet's SNIP-12 order capability instead of the Arc one. The alert opens the order's one-tap sign.
import { useEffect, useState } from "react";
import { disablePush, enablePush, pushEnabled, pushSupported } from "@/lib/client/push";
import { ensureSnAuth } from "@/lib/client/starknetConditions";
import { walletError } from "@/lib/client/walletError";
import type { Connected } from "@/lib/client/communityWallets";
import { useToast } from "@/components/Toast";
import { Bell } from "@/components/icons";

export function SnPushToggle({ conn, maker }: { conn: Connected; maker: string }) {
  const toast = useToast();
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let dead = false;
    pushEnabled().then((v) => { if (!dead) setOn(v); }).catch(() => { if (!dead) setOn(false); });
    return () => { dead = true; };
  }, [maker]);
  if (!pushSupported()) return null;
  async function flip() {
    setBusy(true);
    try {
      const auth = { "x-sn-cond-auth": await ensureSnAuth(conn, maker) };
      if (on) { await disablePush(maker, auth); setOn(false); toast({ kind: "info", text: "Browser alerts off." }); }
      else { await enablePush(maker, auth); setOn(true); toast({ kind: "ok", text: "Browser alerts on: you'll be notified when an order triggers, even with this tab closed." }); }
    } catch (e) {
      toast({ kind: "err", text: walletError(e) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <button type="button" className="btn-ghost btn-sm inline-flex items-center gap-1.5 text-[11px]" disabled={busy || on === null} aria-pressed={!!on} onClick={() => void flip()} data-testid="sn-push-toggle">
      <Bell size={11} /> {busy ? "…" : on ? "Alerts on" : "Turn on alerts"}
    </button>
  );
}
