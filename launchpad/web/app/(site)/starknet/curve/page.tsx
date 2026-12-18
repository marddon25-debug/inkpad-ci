import { redirect } from "next/navigation";

// /starknet/curve (old and shared curve-pad links, and UniPad's redirect to it) has no page of its own: the curve
// launches are listed on STARKPad's Discover tab. Without this it was a 404 (audit r6-nonevm-7).
export default function CurveIndex() {
  redirect("/starknet#board");
}
