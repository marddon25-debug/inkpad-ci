// Master switch for the advanced order types (limit / stop / TP-SL / trailing / DCA). OFF by default
// so a full-tree deploy ships the feature completely DARK — with the flag off, the trade panels render
// exactly as before (no order-type tabs), the /api/live/* order routes return 404, and the
// conditional-order watcher never starts. The operator sets NEXT_PUBLIC_LIVE_ORDERS=1 to turn it on.
// NEXT_PUBLIC_ so the same constant is readable in the browser bundle and on the server.
export const LIVE_ORDERS_ENABLED = process.env.NEXT_PUBLIC_LIVE_ORDERS === "1";
