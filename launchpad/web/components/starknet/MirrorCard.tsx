"use client";
// Terminal page of a Starknet token that is the MIRROR of an Arc token (lib/server/starknet/mirrors.ts): says so, links
// moving it from/to Arc (STARKPad's Mirror tab). A mirror trades ONLY on its Arc-tied market (UniPad's oracle
// extension, owner 2026-11-03: same price and market cap as Arc, sells funnel into Arc's pool): never a free pool.
// This file is the light shell on every Starknet token page: one small fetch. The card itself (MirrorCardBody, which
// brings starknet.js) downloads only when the answer names a mirror.
import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { withBase } from "@/lib/basePath";
import type { MirrorInfo } from "./MirrorCardBody";

const Mirror = dynamic(() => import("./MirrorCardBody").then((m) => m.Mirror), { ssr: false });

export function MirrorCard({ token }: { token: string }) {
  const [m, setM] = useState<MirrorInfo | null>(null);
  useEffect(() => {
    let live = true;
    fetch(withBase(`/api/starknet/mirrors?copy=${token}`)).then((r) => r.json()).then((j) => { if (live) setM(j?.mirror ?? null); }).catch(() => {});
    return () => { live = false; };
  }, [token]);
  if (!m) return null;
  return <Mirror m={m} />;
}
