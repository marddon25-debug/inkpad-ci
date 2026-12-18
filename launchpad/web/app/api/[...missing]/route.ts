import { NextResponse } from "next/server";

// An API address that does not exist answers JSON. Without this it answered the HTML 404 page, which carries the
// default site's title and link-preview tags on every domain this server serves, STARKPad's included (owner
// 2026-12-08: no other site's name on STARKPad). Every real route is more specific than this catch-all and wins.
const notFound = () => NextResponse.json({ error: "not found" }, { status: 404, headers: { "cache-control": "no-store" } });

export function GET() { return notFound(); }
export function POST() { return notFound(); }
export function PUT() { return notFound(); }
export function PATCH() { return notFound(); }
export function DELETE() { return notFound(); }
