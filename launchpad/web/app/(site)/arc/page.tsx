import { redirect } from "next/navigation";

// The old pre-release Arc workbench said launches were disabled; Arc launches are live, so this opens the live page.
export default function Page() { redirect("/chain/arc-mainnet"); }
