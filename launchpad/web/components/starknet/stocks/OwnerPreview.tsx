"use client";
// Owner preview of the Stocks tab (go-live phase A, ./gate.ts STOCKS_B_PREVIEW_ON). Everyone sees `children` (STARKPad's
// home, exactly what /starknet/stocks serves while the gate is off). Only when the connected Starknet wallet gets
// ok:true from the server's access check (region + stage; stage unset = owner = only STOCK_ROUTE_B_OWNER_ACCOUNTS)
// does the tab replace it. The API refuses every quote and order from anyone else on its own.
import { useEffect, useState, type ReactNode } from "react";
import { usePoll } from "@/lib/client/poll";
import { stocksAccessUrl, type StocksAccess } from "@/lib/client/stocksApi";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { StocksBTab } from "./StocksB";

/** The tab shows only for a definite yes from the server for THIS wallet (no wallet, loading, an error or a no: home). */
export const previewAllowed = (address: string | null | undefined, access: StocksAccess | null | undefined): boolean =>
  !!address && !!access && access.ok === true;

/** Owner 2026-12-16 ("charts and things don't show up when opened"): on every open the home page showed for ~2 s (longer in
 *  Brave) while the wallet reconnected and the access check answered, then the tab replaced it. A browser that got a
 *  yes before now shows the stocks layout's skeleton during that wait (never the tab itself: that still needs the
 *  server's yes for THIS wallet), and the server's last answer for this wallet is kept for 10 minutes so a reload
 *  shows the tab at once. A no clears the mark and shows home. */
export const PREVIEW_SEEN_KEY = "starkpad:stocks-preview-seen:v1";
export const ACCESS_KEEP_MS = 600_000;

function PreviewSkeleton() {
  return (
    <div className="mx-auto w-full space-y-3 min-[1400px]:mx-[calc(50%_-_min(780px,50vw_-_24px))] min-[1400px]:w-auto" aria-busy="true" aria-label="Loading stocks" data-testid="sn-stocks-b-preview-loading">
      <section className="glass min-w-0 space-y-3 p-2.5 sm:p-4 lg:p-5">
        <div className="h-20 animate-pulse rounded-2xl bg-white/[0.03]" />
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_380px] xl:grid-cols-[272px_minmax(0,1fr)_380px]">
          <div className="hidden h-[620px] animate-pulse rounded-2xl bg-white/[0.03] xl:block" />
          <div className="h-[420px] animate-pulse rounded-2xl bg-white/[0.03] lg:h-[620px]" />
          <div className="h-[360px] animate-pulse rounded-2xl bg-white/[0.03]" />
        </div>
      </section>
    </div>
  );
}

export function StocksBOwnerPreview({ closed = null, children }: { closed?: string | null; children: ReactNode }) {
  const { address } = useStarknetWallet();
  const access = usePoll<StocksAccess>(address ? stocksAccessUrl(address) : null, { every: 60_000, persist: true, persistTtl: ACCESS_KEEP_MS });
  const [seen, setSeen] = useState<boolean | null>(null);
  useEffect(() => { try { setSeen(localStorage.getItem(PREVIEW_SEEN_KEY) === "1"); } catch { setSeen(false); } }, []);
  const ok = previewAllowed(address, access.data);
  const no = !!address && access.data?.ok === false;
  useEffect(() => {
    try { if (ok) localStorage.setItem(PREVIEW_SEEN_KEY, "1"); else if (no) localStorage.removeItem(PREVIEW_SEEN_KEY); } catch { /* private mode */ }
  }, [ok, no]);
  // waiting on the wallet or the check (no answer yet, no no): the skeleton, for 8 s at most, then home
  const [late, setLate] = useState(false);
  useEffect(() => { const t = setTimeout(() => setLate(true), 8_000); return () => clearTimeout(t); }, []);
  if (!ok) return seen && !no && !late && !access.error ? <PreviewSkeleton /> : <>{children}</>;
  return (
    <div className="mx-auto w-full space-y-3 min-[1400px]:mx-[calc(50%_-_min(780px,50vw_-_24px))] min-[1400px]:w-auto">
      <p className="text-[12px] text-warn">Owner preview: not public. Only allowlisted accounts see this tab and can trade.</p>
      <section className="glass min-w-0 p-2.5 sm:p-4 lg:p-5">
        <StocksBTab closed={closed} />
      </section>
    </div>
  );
}
