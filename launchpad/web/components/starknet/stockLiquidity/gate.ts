// The stock liquidity page's switch (launchpad/docs/STOCK_LIQUIDITY_DESIGN.md). On only when BOTH hold:
//   1. NEXT_PUBLIC_STARKNET_STOCKS_LP=1 (baked in at build time; unset = the page ships dark), and
//   2. the S- stocks themselves are on for this build: the public gate, or the owner preview (components/starknet/stocks/gate.ts).
// While only the owner preview is on, the page shows for a wallet the SERVER lets trade stocks and for nobody else
// (the same access answer the stocks tab uses); the API refuses everyone else on its own.
// Pure: tested in scripts/starknet-stock-liquidity.test.mjs.
import { STOCKS_B_ON, STOCKS_B_PREVIEW_ON } from "@/components/starknet/stocks/gate";

export type StocksLpMode = "off" | "owner" | "public";
export function stocksLpMode(lpFlag: string | undefined, stocksOn: boolean, previewOn: boolean): StocksLpMode {
  if ((lpFlag ?? "").trim() !== "1") return "off";
  return stocksOn ? "public" : previewOn ? "owner" : "off";
}
// (written out in full: Next inlines NEXT_PUBLIC_ values only for the literal process.env.NAME)
export const STOCKS_LP_MODE: StocksLpMode = stocksLpMode(process.env.NEXT_PUBLIC_STARKNET_STOCKS_LP, STOCKS_B_ON, STOCKS_B_PREVIEW_ON);
export const STOCKS_LP_ON: boolean = STOCKS_LP_MODE !== "off";

/** Who sees the page: in "public" mode anyone the server hasn't refused; in "owner" mode only a connected wallet with a
 *  definite yes from the server (no wallet, loading, an error or a no: the page is not shown). */
export function lpPageShown(mode: StocksLpMode, address: string | null | undefined, access: { ok: boolean } | null | undefined): boolean {
  if (mode === "off") return false;
  if (mode === "public") return true;
  return !!address && !!access && access.ok === true;
}
