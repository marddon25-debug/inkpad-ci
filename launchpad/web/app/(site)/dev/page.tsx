"use client";
import dynamic from "next/dynamic";
import { AdminEntryLink } from "@/components/admin/AdminEntryLink";

// The wallet SDKs load in the browser only (see MoveCreate.tsx).
const ProLaunch = dynamic(() => import("@/components/dev/ProLaunch").then((m) => m.ProLaunch), {
  ssr: false,
  loading: () => <div className="glass p-4 text-sm text-mut">Loading…</div>,
});

export default function DevPage() {
  return (
    <div className="mx-auto max-w-6xl">
      {/* only for the selected chain's pad owner: /dev/admin */}
      <AdminEntryLink />
      <ProLaunch />
    </div>
  );
}
