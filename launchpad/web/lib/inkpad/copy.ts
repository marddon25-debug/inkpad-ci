/** Puts `text` on the clipboard; false when this browser would not let it. The browsers inside some phone wallets have no
 *  clipboard for a page, or refuse it: there the old way still works while the tap that asked for it is fresh. A caller
 *  told "false" shows the text itself, so nobody pastes something older in the belief that it was copied. */
export async function inkCopy(text: string): Promise<boolean> {
  try { if (navigator.clipboard) { await navigator.clipboard.writeText(text); return true; } } catch { /* refused: the old way */ }
  const had = document.activeElement as HTMLElement | null, box = document.createElement("textarea");
  box.value = text;
  box.readOnly = true; // (or a phone opens its keyboard for it)
  box.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px";
  (had?.closest('[role="dialog"]') ?? document.body).append(box); // (an open window keeps the focus inside itself)
  try {
    box.focus({ preventScroll: true });
    box.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch { return false; } finally { box.remove(); had?.focus?.({ preventScroll: true }); }
}
