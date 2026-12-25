// A press that costs a lot asks first: the first one only shows what it costs, the next one does it. The second half of a double tap is
// no answer to that, and a row of hurried taps is none either: whoever taps on and on has read nothing. A press agrees only after a
// moment without one.
//
// Pure. Tested in scripts/inkpad-twice.test.mjs.
export const TWICE_MS = 700;

/** Whether this press comes too soon to be an answer: too soon after the question (`asked`, in ms), or after the tap before it. Every
 *  tap that is looked at here is noted in `taps`. */
export function tooSoon(taps: { current: number }, asked: number, now = Date.now()): boolean {
  const last = Math.max(taps.current, asked);
  taps.current = now;
  return now - last < TWICE_MS;
}
