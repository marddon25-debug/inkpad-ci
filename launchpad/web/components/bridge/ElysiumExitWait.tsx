"use client";
// The Elysium exit wait as text, read live (lib/client/elysiumExitDelay.ts): "about 24 hours", or "-" while unread.
// For copy outside the bridge card that used to say a fixed "5.6 days".
import { exitDelayText } from "@/lib/bridge/elysium";
import { useElysiumExitDelay } from "@/lib/client/elysiumExitDelay";

export function ElysiumExitWait({ prefix = "about " }: { prefix?: string }) {
  const t = exitDelayText(useElysiumExitDelay());
  return <>{t === "-" ? "-" : `${prefix}${t}`}</>;
}
