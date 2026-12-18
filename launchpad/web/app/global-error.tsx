"use client";
// The root layout itself failed: a bare page with a retry (no providers, no styles to rely on).
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", background: "#0b0d12", color: "#e8eaf0", display: "grid", placeItems: "center", minHeight: "100vh", margin: 0 }}>
        <div style={{ textAlign: "center", padding: 24 }}>
          <p style={{ fontSize: 18, fontWeight: 600, margin: 0 }}>Something went wrong</p>
          <p style={{ opacity: 0.7, fontSize: 14 }}>Nothing was sent from your wallet.</p>
          <button type="button" onClick={() => reset()} style={{ marginTop: 16, padding: "10px 20px", borderRadius: 12, border: "1px solid #3a3f4b", background: "transparent", color: "inherit", fontWeight: 600, cursor: "pointer" }}>Try again</button>
        </div>
      </body>
    </html>
  );
}
