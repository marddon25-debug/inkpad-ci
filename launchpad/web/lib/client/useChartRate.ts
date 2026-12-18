"use client";
import { useRef } from "react";
import { chartRate } from "@/lib/chartRate";

/** `live` held steady for a chart (lib/chartRate): reset when `key` (the token) changes. */
export function useChartRate(live: number, key: string): number {
  const r = useRef({ key: "", rate: 0 });
  if (r.current.key !== key) r.current = { key, rate: 0 };
  r.current.rate = chartRate(r.current.rate, live);
  return r.current.rate;
}
