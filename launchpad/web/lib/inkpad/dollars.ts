import { fmtUsd } from "../format";

/** A sum of dollars with its cents, and no more digits than that ("$1,265.33", never "$1,265.3299"). */
export const dollars = (n: number): string => (n >= 1 ? `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : fmtUsd(n));
