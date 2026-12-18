"use client";
import { WagmiProvider } from "wagmi";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LazyMotion, MotionConfig } from "framer-motion";
import { useEffect, useState } from "react";
import { wagmiConfig } from "@/lib/wagmi";
import { WalletHost } from "./wallet/WalletHost";
import { CompromisedGuard } from "./wallet/CompromisedGuard";
import { loadAppFeeBps } from "@/lib/client/appFeeLive";
import { replayEarly } from "@/lib/client/earlyInput";


// The animation engine arrives after first paint; the shell's `m` components render statically until then.
const loadMotion = () => import("@/lib/client/motionFeatures").then((m) => m.default);

export function Providers({ children }: { children: React.ReactNode }) {
  const [qc] = useState(() => new QueryClient());
  // The owner-set app fee, fetched once per session (falls back to 0.3%).
  useEffect(() => { void loadAppFeeBps(); }, []);
  // Runs after the whole tree has hydrated (a parent's effects follow its children's): what was typed or tapped on the
  // server-rendered page before then is applied now (lib/client/earlyInput.ts).
  useEffect(() => { replayEarly(); }, []);
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={qc}>
        {/* Framer Motion animations honor the OS "reduce motion" setting (CSS
            animations are handled by the media query in globals.css). */}
        <LazyMotion features={loadMotion}>
          <MotionConfig reducedMotion="user">
            {children}
            {/* The one wallet layer: every network's connection, the shared connect sheet. */}
            <WalletHost />
            {/* A reported-hacked wallet is disconnected on sight (lib/compromisedWallets.ts). */}
            <CompromisedGuard />
          </MotionConfig>
        </LazyMotion>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
