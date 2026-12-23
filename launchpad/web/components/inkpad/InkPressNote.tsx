"use client";
// Under a button of useInkPress: what went wrong, what is late, what has landed.
import { inkChain, inkTxUrl } from "./inkChain";
import { InkLate } from "./InkLate";
import type { useInkPress } from "./useInkPress";

export function InkPressNote({ p }: { p: Pick<ReturnType<typeof useInkPress>, "late" | "error" | "done"> }) {
  return (<>
    <InkLate hash={p.late} />
    {p.error ? <p className="text-[12.5px] text-down" role="alert">{p.error}</p> : null}
    {p.done ? <p className="text-[12.5px] text-up" role="status">{p.done.text} <a className="underline" href={inkTxUrl(inkChain(), p.done.hash)} target="_blank" rel="noopener noreferrer">View transaction</a></p> : null}
  </>);
}
