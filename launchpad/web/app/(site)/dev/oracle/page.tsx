// /dev/oracle: the multi-chain trade card on the testnet hub's test token (Arbitrum Sepolia home, OP Sepolia oracle
// pool), for checking the card without a UniPad launch page. Off in production builds unless NEXT_PUBLIC_ORACLE_PREVIEW=1.
import { Suspense } from "react";
import { notFound } from "next/navigation";
import { OraclePreview } from "./OraclePreview";

export default function OraclePreviewPage() {
  if (process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_ORACLE_PREVIEW !== "1") notFound();
  return (
    <div className="mx-auto max-w-md space-y-3 p-4">
      <h1 className="font-display text-lg font-bold">Oracle pool preview (testnet)</h1>
      <Suspense><OraclePreview /></Suspense>
    </div>
  );
}
