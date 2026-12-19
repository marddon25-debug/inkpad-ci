// The terminal's token list: pure, tested in scripts/inkpad-site.test.mjs.
import { inkFilter, inkSort, type InkRow, type InkSort } from "./board";

export const INK_TERMINAL_SORTS: readonly { k: InkSort; label: string }[] = [
  { k: "volume", label: "Volume" },
  { k: "new", label: "New" },
  { k: "top", label: "Market cap" },
];

/** A token address from the page's ?t= (lower-cased), or "" when it is not one. */
export const inkTerminalPick = (raw: string | null | undefined): string => (/^0x[0-9a-fA-F]{40}$/.test(String(raw ?? "").trim()) ? String(raw).trim().toLowerCase() : "");

/** The rows the list shows, and the token the terminal opens: the one asked for when it is listed (or the list has
 *  not been read yet), else the first row of the list as sorted, else none. */
export function inkTerminalView<T extends InkRow>(rows: readonly T[] | null, query: string, sort: InkSort, asked: string): { rows: T[]; open: string } {
  if (!rows) return { rows: [], open: asked };
  const sorted = inkSort(rows, sort);
  const listed = asked && sorted.some((t) => t.address.toLowerCase() === asked);
  return { rows: inkFilter(sorted, query), open: listed ? asked : sorted[0]?.address.toLowerCase() ?? "" };
}
