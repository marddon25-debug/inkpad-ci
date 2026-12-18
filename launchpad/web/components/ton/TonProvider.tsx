"use client";
// TonConnect for the UniPad TON pages only (loaded by /ton, /ton/create and TON token pages).
import { TonConnectUIProvider } from "@tonconnect/ui-react";
import { withBase } from "@/lib/basePath";

export function TonProvider({ children }: { children: React.ReactNode }) {
  const manifestUrl = typeof window === "undefined" ? "" : `${window.location.origin}${withBase("/tonconnect-manifest.json")}`;
  if (!manifestUrl) return null;
  return <TonConnectUIProvider manifestUrl={manifestUrl}>{children}</TonConnectUIProvider>;
}
