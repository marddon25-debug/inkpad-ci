/** A phone or a tablet, where a wallet is an app and not an extension. An iPad's browsers call themselves a Mac, and Chrome on
 *  a large Android tablet a Linux computer: a Mac has no touch screen, and a computer's first pointer is not a finger. */
export const inkHandheld = (ua: string, touches: number, finger: boolean): boolean =>
  /Android|iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && touches > 1) || (/X11; Linux/.test(ua) && touches > 1 && finger);

/** This visitor's device. */
export const onHandheld = (): boolean =>
  typeof navigator !== "undefined" && inkHandheld(navigator.userAgent, navigator.maxTouchPoints || 0, typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches);
