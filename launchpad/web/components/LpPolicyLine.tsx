// The EVM LP line (lib/lpPolicy.ts), one component for both places it appears: beside the create
// page's launch button (before signing) and on the token page's lock row. The text is chosen by the
// caller from the chain's custody rule (lpAfterLock / tokenLpLine).
export function EvmLpLine({ text, as = "p" }: { text: string; as?: "p" | "li" }) {
  if (as === "li") return <li data-testid="lp-platform-line">• <b className="text-fg">{text}</b></li>;
  return <p data-testid="evm-lp-line" className="text-[12px] leading-relaxed text-fg">{text}</p>;
}
