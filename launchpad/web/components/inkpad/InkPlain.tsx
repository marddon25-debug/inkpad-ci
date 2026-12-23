// A page of INK's that stands alone: in the place of the frame round the pages when that broke (InkCrash.tsx), the last page there
// is (InkLast.tsx), and the one for an address outside the app's own path (app/not-found.tsx). It leans on nothing, neither a
// stylesheet nor a font, a picture or another part of the site, and says itself what the site's stylesheet would decide otherwise.
import type { CSSProperties, ReactNode } from "react";

const drop: CSSProperties = { display: "inline-flex", alignItems: "center", justifyContent: "center", minHeight: 50, padding: "0 24px", border: 0, borderRadius: 999, font: "inherit", fontSize: 16, fontWeight: 700, textDecoration: "none", cursor: "pointer" };
/** The first action, and the other one. */
export const MILK: CSSProperties = { ...drop, color: "#4a14c8", background: "linear-gradient(180deg, #ffffff 0%, #f1eaff 52%, #dccdff 100%)" };
export const GLASS: CSSProperties = { ...drop, color: "#fff", background: "rgb(255 255 255 / 0.13)", boxShadow: "inset 0 0 0 1px rgb(255 255 255 / 0.16)" };

export function InkPlain({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <main id="main-content" data-ink-plain style={{
      position: "fixed", inset: 0, zIndex: 1, overflow: "auto", display: "grid", placeItems: "center", padding: 20, boxSizing: "border-box", textAlign: "center", textWrap: "balance", color: "#fff",
      fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
      background: "radial-gradient(42% 38% at 14% 8%, rgb(180 138 255 / 0.30), transparent 70%), radial-gradient(38% 34% at 90% 14%, rgb(152 100 255 / 0.42), transparent 70%), linear-gradient(180deg, #6229e6 0%, #38128f 48%, #160636 100%)",
    }}>
      <div style={{ maxWidth: 420 }}>
        <svg width="76" height="76" viewBox="0 0 64 64" role="img" aria-label="INK Launcher" style={{ display: "block", margin: "0 auto" }}>
          <circle cx="32" cy="32" r="32" fill="#fff" />
          <path d="M14.5 58.79V36A5 5 0 0 1 24.5 36V63.11A32 32 0 0 1 14.5 58.79ZM27 63.61V17A5 5 0 0 1 37 17V63.61A32 32 0 0 1 27 63.61ZM39.5 63.11V27.5A5 5 0 0 1 49.5 27.5V58.79A32 32 0 0 1 39.5 63.11Z" fill="#7132F5" />
        </svg>
        <h1 style={{ margin: "22px 0 0", fontSize: 32, lineHeight: 1.15, fontWeight: 800, letterSpacing: "-0.01em", color: "#fff" }}>{title}</h1>
        {note ? <p style={{ display: "inline-block", margin: "16px 0 0", padding: "9px 16px", borderRadius: 999, background: "rgb(5 1 18 / 0.5)", fontSize: 14.5, lineHeight: "20px", fontWeight: 600 }}>{note}</p> : null}
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 10, marginTop: 24 }}>{children}</div>
      </div>
    </main>
  );
}
