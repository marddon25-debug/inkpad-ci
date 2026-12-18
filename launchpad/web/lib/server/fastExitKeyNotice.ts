// The one line that says the reserve's key secret isn't a private key. Said ONCE per process, whoever notices first:
// the boot file (lib/server/fastExitFillerBoot.ts, at start) or the reserve job (lib/server/fastExitFiller.ts, on its
// first use by a request). Each used to keep its own "said it" flag, so v466's leader logged the line twice, 19 s apart
// (boot at 19:01:45 UTC, then the first GET /api/elysium/fastexit at 19:02:04). The flag lives on globalThis because
// the two files are bundled separately (instrumentation vs the route). No "server-only" marker: the boot file imports
// it. Only the key's shape is ever tested; its value is never passed in here and never printed.
const G = globalThis as { __fastExitKeyWarned?: boolean };
export const FASTEXIT_KEY_NOTICE = "[fastexit] key is not a valid private key; reserve off";
export function warnInvalidKeyOnce(): void {
  if (G.__fastExitKeyWarned) return;
  G.__fastExitKeyWarned = true;
  console.log(FASTEXIT_KEY_NOTICE);
}
