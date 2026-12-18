"use client";
import { Check } from "@/components/icons";
import { bridgeLabel as label, bridgeColor as color, bridgeIsMainnet } from "@/lib/chains";
import { ChainLogo } from "@/components/ChainLogo";
import { usePopupMenu } from "./usePopupMenu";
import { ChainStatusChip } from "./ChainStatusChip";

export interface ChainOption {
  key: string;
  live: boolean; // has a deployed + peered OFT
}

/** A modern chain picker - logo + name button that opens a popover of chains,
 *  each with its real brand mark and a live/soon status. Replaces the plain
 *  <select> on the bridge. */
export function ChainSelect({
  value,
  options,
  onChange,
  disabledKeys = [],
}: {
  value: string;
  options: ChainOption[];
  onChange: (key: string) => void;
  disabledKeys?: string[];
}) {
  const menu = usePopupMenu();
  const { open } = menu;

  return (
    <div ref={menu.rootRef} className="relative" onKeyDown={menu.onMenuKeyDown}>
      <button
        ref={menu.triggerRef}
        type="button"
        onClick={menu.toggle}
        onKeyDown={menu.onTriggerKeyDown}
        aria-label={`Network: ${label(value)}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menu.id : undefined}
        className="flex w-full items-center gap-2.5 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2.5 text-left transition hover:border-white/20"
      >
        <ChainLogo chainKey={value} color={color(value)} size={20} />
        <span className="flex-1 truncate font-semibold text-fg">{label(value)}</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className={`shrink-0 text-mut transition-transform ${open ? "rotate-180" : ""}`}>
          <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open && (
        <div id={menu.id} role="menu" aria-label="Network" className="absolute z-30 mt-2 max-h-[min(20rem,60dvh)] w-full overflow-auto overscroll-contain rounded-xl border border-white/10 bg-panel2/95 p-1.5 shadow-card backdrop-blur">
          {options.map(({ key, live }) => {
            const disabled = disabledKeys.includes(key);
            const selected = key === value;
            return (
              <button
                key={key}
                type="button"
                role="menuitemradio"
                tabIndex={-1}
                aria-checked={selected}
                disabled={disabled}
                onClick={() => { if (!disabled) { onChange(key); menu.close(true); } }}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
                  disabled ? "cursor-not-allowed opacity-40" : selected ? "bg-acc/10" : "hover:bg-white/[0.05]"
                }`}
              >
                <ChainLogo chainKey={key} color={color(key)} size={18} muted={disabled} />
                <span className="flex-1 truncate text-sm font-medium text-fg">{label(key)}</span>
                {bridgeIsMainnet(key) && <span className="rounded bg-white/[0.06] px-1 py-0.5 text-[9px] uppercase tracking-wide text-mut">main</span>}
                {live ? (
                  <span className="inline-flex items-center gap-1 text-[10px] text-up">
                    <span className="h-1.5 w-1.5 rounded-full bg-up" /> live
                  </span>
                ) : (
                  <ChainStatusChip badge="soon" />
                )}
                {selected && <Check size={14} className="text-acc" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
