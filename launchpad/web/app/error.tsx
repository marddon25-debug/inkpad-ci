"use client";
// Any page that throws while rendering: a plain retry, in no site's name (this sits above every
// site's layout).
export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="mx-auto max-w-md px-4 py-24 text-center">
      <p className="text-lg font-semibold">Something went wrong</p>
      <p className="mt-1 text-sm opacity-70">This page couldn&apos;t load. Nothing was sent from your wallet.</p>
      <button type="button" onClick={() => reset()} className="mt-5 rounded-xl border border-current/20 px-5 py-2.5 text-sm font-semibold hover:opacity-80">Try again</button>
    </div>
  );
}
