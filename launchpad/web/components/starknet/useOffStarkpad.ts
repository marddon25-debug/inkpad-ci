"use client";
import { useSyncExternalStore } from "react";
import { isStarkpadHost } from "@/lib/starknet/links";

const noSub = () => () => {};
/** True on a host that is NOT STARKPad's own (its /starknet links redirect cross-site there): false while rendering
 *  on the server, so hydration matches and only the prefetch setting changes once mounted. */
export const useOffStarkpad = (): boolean => useSyncExternalStore(noSub, () => !isStarkpadHost(window.location.hostname), () => false);
