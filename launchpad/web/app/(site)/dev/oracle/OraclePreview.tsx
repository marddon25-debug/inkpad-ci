"use client";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { ORACLE_POOLS } from "@/lib/multichain/oraclePools";

const OracleTrade = dynamic(() => import("@/components/multichain/OracleTrade").then((m) => m.OracleTrade), { ssr: false });

/** The first testnet market's token, or the one `?token=` names (e.g. the Arc Testnet token with a Starknet Sepolia market). */
export function OraclePreview() {
  const want = useSearchParams()?.get("token")?.toLowerCase();
  const t = ORACLE_POOLS.find((p) => p.testnet && (!want || p.homeToken.toLowerCase() === want));
  if (!t) return <p className="text-sm text-mut">No testnet oracle pool listed{want ? " for that token" : ""}.</p>;
  return <OracleTrade homeChainId={t.home} homeToken={t.homeToken} symbol="TEST" decimals={18} />;
}
