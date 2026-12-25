"use client";
// The Bundler has the keys of many wallets in its page while it is open, and so has the page that makes new ones. So each stands in a
// document of its own: it is loaded whole when it is opened, which puts its own rule in force about where a page may send anything (next.config.js, inkKeyPage), and left
// whole, which takes everything it knew out of the browser's memory.
import { INKPAD } from "./site";

/** The address this document was loaded from. (Pages that follow inside it change the address, not this.) */
const LOADED = typeof window === "undefined" ? "" : String(window.location?.pathname ?? "");
const KEYS = ["/bundle", "/wallets"].map((p) => `${INKPAD.home}${p}`);
export const isInkDesk = (path: string): boolean => { const at = path.replace(/\/+$/, ""); return KEYS.some((p) => at.endsWith(p)); };
/** This document is the Bundler's own, or that other page's. */
export const inkDeskLoaded = (): boolean => isInkDesk(LOADED);
/** A link between two pages of this site that is to be loaded whole: to one of these two, or away from it. */
export const inkWhole = (from: string, to: string): boolean => from !== to && (isInkDesk(to) || inkDeskLoaded());
