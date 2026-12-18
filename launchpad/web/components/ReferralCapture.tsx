"use client";
import { useEffect } from "react";
import { captureRef } from "@/lib/client/referral";
import { captureSnRef } from "@/lib/client/starknetRefCapture";

// Runs once on load: stores a ?ref=<addr> referrer (first-touch) and cleans the URL.
export function ReferralCapture() {
  useEffect(() => {
    captureSnRef(); // a Starknet code (?ref=0x…felt); an EVM one is captureRef's
    captureRef();
  }, []);
  return null;
}
