// For the browser tests only: the site's own server, started with `node --import`, asks a stand-in instead of Relay's server
// (ci/inkpad-paid-e2e.mjs plays it). Nothing else it asks is touched, and the site's code stays the one that goes live.
const to = process.env.RELAY_STAND_IN, real = globalThis.fetch, RELAY = "https://api.relay.link/";
if (to) globalThis.fetch = (what, how) => {
  const url = typeof what === "string" ? what : what instanceof URL ? what.href : what?.url ?? "";
  return url.startsWith(RELAY) ? real(`${to}/${url.slice(RELAY.length)}`, how) : real(what, how);
};
