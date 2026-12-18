"use client";
// A bridge error in the page's language (lib/starknet/bridgeErrors.ts maps the server's sentence to a dictionary key
// with its numbers), and, when the coin picked can't arrive in one signature, the stable that does as one button.
// Under a no-route error: the nearby options that quoted just now (lib/starknet/bridgeAlts.ts), one clickable line each.
import { useT } from "@/lib/i18n/client";
import { bridgeErrorText } from "@/lib/starknet/bridgeErrors";
import { altLine, type BridgeAlt } from "@/lib/starknet/bridgeAlts";

export function BridgeError({ message, className, suggest, onSuggest, alternatives, onAlternative }: { message: string; className?: string; suggest?: string; onSuggest?: (token: string) => void; alternatives?: BridgeAlt[]; onAlternative?: (a: BridgeAlt) => void }) {
  const { t } = useT();
  if (!message && !suggest) return null;
  const alts = alternatives && onAlternative ? alternatives : [];
  return (
    <>
    <p role="alert" className={className}>
      {message ? bridgeErrorText(t, message) : null}
      {suggest && onSuggest ? (
        <button type="button" onClick={() => onSuggest(suggest)} className="ms-1 font-semibold text-acc underline hover:brightness-110" data-bridge-suggest={suggest}>
          {t("Receive {token} instead", { token: suggest })}
        </button>
      ) : null}
    </p>
    {alts.length ? (
      <ul className="mt-1 space-y-1 text-center text-xs" data-bridge-alternatives>
        {alts.map((a) => {
          const l = altLine(a);
          return (
            <li key={`${a.network}|${a.destToken}`}>
              <button type="button" onClick={() => onAlternative!(a)} className="font-semibold text-acc underline hover:brightness-110" data-bridge-alt={`${a.network}|${a.destToken}`}>
                {t(l.key, l.vars)}
              </button>
            </li>
          );
        })}
      </ul>
    ) : null}
    </>
  );
}
