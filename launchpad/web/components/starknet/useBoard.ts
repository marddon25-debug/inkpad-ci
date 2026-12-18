"use client";
// The STARKPad board's one shared poll, in a module of its own (2026-12-08 load pass): the home page needs only this
// hook, not LaunchBoard's cards and search (LaunchBoard.tsx re-exports it for older imports).
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import type { BoardData } from "./LaunchBoard";

export function useBoard(refreshKey = 0) {
  return usePoll<BoardData>(withBase(`/api/starknet/launches?live=1&r=${refreshKey}`), { every: 30_000, persist: true });
}
