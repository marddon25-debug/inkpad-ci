// Which visitors get the wallets' apps and which their extensions: node --test scripts/inkpad-device.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

const { inkHandheld, onHandheld } = await import("../lib/inkpad/device.ts");
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

test("phones, by their own name", () => {
  for (const ua of ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1", "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36", "Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0", "Mozilla/5.0 (iPad; CPU OS 12_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148"]) assert.equal(inkHandheld(ua, 5, true), true, ua);
});
test("an iPad says that it is a Mac: its touch screen tells", () => {
  assert.equal(inkHandheld(MAC, 5, true), true);
  assert.equal(inkHandheld(MAC, 5, false), true); // (with a keyboard and a trackpad on it)
  assert.equal(inkHandheld(MAC, 0, false), false); // a Mac
});
test("a large Android tablet asks for desktop pages as Linux: a finger is its first pointer", () => {
  assert.equal(inkHandheld(LINUX, 10, true), true);
  assert.equal(inkHandheld(LINUX, 10, false), false); // a laptop with a touch screen
  assert.equal(inkHandheld(LINUX, 0, false), false);
});
test("Windows and Chromebooks keep the extensions, touch screen or not", () => {
  for (const ua of ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36", "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36"]) assert.equal(inkHandheld(ua, 10, true), false, ua);
});
test("on a server there is no device", () => { assert.equal(typeof onHandheld(), "boolean"); });
