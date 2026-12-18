import { redirect } from "next/navigation";

// "Mirror my holdings" lives on each destination's own site (owner 2026-11-03): Starknet on STARKPad's Mirror tab,
// Elysium on ElysPad. This path only forwards old links.
export default function MirrorRedirect() {
  redirect("/starknet#mirror");
}
