// The token page. Synchronous on purpose: an async page under loading.tsx suspends, so a direct load flushed the
// skeleton first and streamed the server-rendered header at the very END of the document, behind the RSC payload
// (v440-v442: UNIPAD/AMC price 1.0 s -> 4.5-5.6 s on a throttled phone; "Market cap" at byte 607K of 618K). The seed
// is awaited ABOVE the boundary, in ./layout.tsx, and only for document loads; see there.
import TokenPageClient from "./TokenPageClient";

export default function TokenPage() {
  return <TokenPageClient />;
}
