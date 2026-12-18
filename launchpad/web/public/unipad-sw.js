/* Alerts service worker. Shows order-trigger pushes and opens the one-tap sign page on click.
   It holds no keys and signs nothing: tapping only opens the site, where the wallet asks to sign. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

// Each site alerts under its own name and mark: on STARKPad's hosts that is STARKPad's (same hosts as lib/site.ts).
const STARKPAD = /^(?:(?:www\.)?starkpad\.fun|starkpad\.unipad\.club)$/i.test(self.location.hostname);
const SITE = STARKPAD ? "STARKPad" : "UniPad";
const ICON = STARKPAD ? "/launchpad/starkpad-180.png" : "/launchpad/unipad-180.png";
const BADGE = STARKPAD ? "/launchpad/starkpad-32.png" : "/launchpad/unipad-32.png";

self.addEventListener("push", (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (_) { d = { title: SITE, body: event.data ? event.data.text() : "" }; }
  const url = typeof d.url === "string" && d.url.startsWith("/") ? d.url : "/";
  event.waitUntil(
    self.registration.showNotification(d.title || SITE + " alert", {
      body: d.body || "",
      tag: d.tag || undefined,
      renotify: !!d.tag,
      requireInteraction: true,
      icon: ICON,
      badge: BADGE,
      data: { url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "/", self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url === url && "focus" in c) return c.focus();
      }
      return self.clients.openWindow(url);
    }),
  );
});
