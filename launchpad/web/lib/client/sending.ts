// The way to the code that sends (sendCode.ts). `sendCode()` is called ahead, when a box stands or a price is asked for, and
// awaited at the press, before anything is asked of the wallet: by then it is there.
let code: Promise<typeof import("./sendCode")> | null = null;

export const sendCode = (): Promise<typeof import("./sendCode")> => (code ??= import("./sendCode").catch(() => {
  code = null; // (the next call tries again)
  throw new Error("A part of this page could not be loaded, so nothing was sent. Reload the page and try again.");
}));
/** Fetches it without waiting for it. */
export const warmSend = (): void => { sendCode().catch(() => {}); };
