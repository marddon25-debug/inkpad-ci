"use client";
// The white bead under a picker's pressed tab, laid where that tab really stands. Tabs whose labels differ in length
// ("New" beside "Market cap", "Trades 1,204" beside "Yours 2") stand in columns of different widths, and a bead cut to
// equal thirds leaves part of the label on the dark ground. Until this has run, the style sheet's equal thirds hold.
import { useEffect, useState } from "react";

export function useInkBead(): (el: HTMLElement | null) => void {
  const [box, setBox] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!box) return;
    let frame = 0;
    const lay = () => {
      const on = box.querySelector<HTMLElement>('[aria-pressed="true"]');
      if (!on) return void box.style.setProperty("--bw", "0px"); // (none is on: no bead)
      const at = on.offsetLeft, wide = on.offsetWidth;
      if (!wide) return; // (folded away: laid when it opens, by the size observer)
      box.style.setProperty("--bx", `${at}px`);
      box.style.setProperty("--bw", `${wide}px`);
      if (!frame) frame = requestAnimationFrame(() => { box.dataset.bead = "on"; }); // it slides from now on, not into its first place
    };
    const sized = new ResizeObserver(lay); // (it is called once at the start as well, when the page has been laid out)
    const watch = () => { for (const b of box.querySelectorAll("button")) sized.observe(b); };
    watch();
    // (a tab is pressed, or one is added: "Yours" comes with the wallet)
    const picked = new MutationObserver((seen) => { if (seen.some((m) => m.type === "childList")) watch(); lay(); });
    picked.observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-pressed"] });
    return () => { cancelAnimationFrame(frame); picked.disconnect(); sized.disconnect(); };
  }, [box]);
  return setBox;
}
