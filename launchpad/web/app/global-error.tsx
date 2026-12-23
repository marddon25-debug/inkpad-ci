"use client";
import { InkLast } from "@/components/inkpad/InkLast";

/** The root layout itself broke: a page of its own, without the wallet, the messages and the stylesheets. */
export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, background: "#160636" }}>
        {/* (React puts these two into the head: the ones that stood there go with the layout, and a phone would show the page tiny) */}
        <title>INK Launcher</title>
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <InkLast error={error} />
      </body>
    </html>
  );
}
