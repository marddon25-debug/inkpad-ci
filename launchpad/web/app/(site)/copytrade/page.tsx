// /copytrade - follow pump.fun wallets and copy their trades from this tab (lib/client/copytrade).
import type { Metadata } from "next";
import { CopyTrade } from "@/components/copytrade/CopyTrade";

export const metadata: Metadata = {
  title: "Copytrade pump.fun wallets",
  description: "Follow pump.fun wallets and copy their bonding-curve and PumpSwap trades the moment they land, from wallets only your browser holds.",
};

export default function CopyTradePage() {
  return <CopyTrade />;
}
