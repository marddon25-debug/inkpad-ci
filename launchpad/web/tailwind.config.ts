import type { Config } from "tailwindcss";
import { inkCssGlobs } from "./lib/inkpad/cssFiles";

const inkBuild = String(process.env.NEXT_PUBLIC_CHAINS ?? "").trim() === "ink-mainnet";
// Everything on INK Launcher is round (owner 2026-12-22): its own scale for the shared parts' corners, where a control of up
// to 36 px (lg) or 44 px (xl) has fully round ends. Every other build keeps Tailwind's.
const inkRound = { sm: "10px", DEFAULT: "12px", md: "14px", lg: "18px", xl: "22px", "2xl": "28px", "3xl": "36px" };

const config: Config = {
  // INK Launcher's own build: only the files its pages reach (lib/inkpad/cssFiles.ts)
  content: String(process.env.NEXT_PUBLIC_CHAINS ?? "").trim() === "ink-mainnet" ? inkCssGlobs() : ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}"],
  theme: {
    extend: {
      ...(inkBuild ? { borderRadius: inkRound } : {}),
      colors: {
        /* Pad navy family. Every neutral is a TINT OF THE BRAND NAVY rather than a pure
           grey: a neutral grey next to #052950 reads as dirty, which is what made the old
           palette and the brand background refuse to sit together. */
        ink: "#000b24",     // midnight - the page floor
        ink2: "#01102a",
        fg: "rgb(var(--fg-rgb, 234 241 247) / <alpha-value>)", // the modern look sets --fg-rgb per site (app/globals.css)      // cool near-white, from the brand's light #D5E0E7 family
        panel: "rgb(var(--panel-rgb, 4 22 44) / <alpha-value>)",
        panel2: "rgb(var(--panel2-rgb, 7 32 56) / <alpha-value>)",
        line: "rgb(var(--line-rgb, 18 58 94) / <alpha-value>)",    // navy-tinted border; a grey rule vanishes on this ground
        mut: "rgb(var(--mut-rgb, 143 166 190) / <alpha-value>)",     // steel-light muted text, AA on panel
        /* Brand constants for the few places that must be exactly on-brand. */
        navy: "#052950",
        steel: "#416d91",
        halo: "#d9c9b1",    // warm glow - restrained, per the guide
        brand: "#acc6e9",
        acc: "rgb(var(--acc-rgb) / <alpha-value>)", // active chain accent
        acc2: "rgb(var(--acc2-rgb) / <alpha-value>)", // active chain secondary
        cyan: "#22d3ee",
        pink: "#ff5db1",
        up: "#62e09e",
        down: "#ff9090",
        warn: "#ffc27a",
        danger: "#ff9090",
      },
      fontFamily: {
        display: ["var(--font-display)", "ui-sans-serif", "system-ui", "sans-serif"],
        sans: ["var(--font-sans)", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "SFMono-Regular", "monospace"],
      },
      boxShadow: {
        glow: "0 0 0 1px rgb(var(--acc-rgb) / 0.22), 0 12px 48px -16px rgb(var(--acc-rgb) / 0.4)",
        glow2: "0 0 0 1px rgb(var(--acc2-rgb) / 0.22), 0 12px 48px -16px rgb(var(--acc2-rgb) / 0.4)",
        card: "0 1px 0 0 rgba(255,255,255,0.04) inset, 0 20px 50px -30px rgba(0,0,0,0.8)",
      },
      backgroundImage: {
        "grid-fade": "linear-gradient(to bottom, rgba(255,255,255,0.03) 1px, transparent 1px), linear-gradient(to right, rgba(255,255,255,0.03) 1px, transparent 1px)",
      },
      keyframes: {
        shimmer: { "100%": { transform: "translateX(100%)" } },
        floaty: {
          "0%,100%": { transform: "translate(0,0) scale(1)" },
          "33%": { transform: "translate(3%,-4%) scale(1.05)" },
          "66%": { transform: "translate(-3%,3%) scale(0.97)" },
        },
        fadeUp: { "0%": { opacity: "0", transform: "translateY(12px)" }, "100%": { opacity: "1", transform: "translateY(0)" } },
        flash: { "0%": { backgroundColor: "rgba(20,241,149,0.18)" }, "100%": { backgroundColor: "transparent" } },
        gradient: { "0%,100%": { backgroundPosition: "0% 50%" }, "50%": { backgroundPosition: "100% 50%" } },
        pulseDot: { "0%,100%": { opacity: "1" }, "50%": { opacity: "0.35" } },
      },
      animation: {
        shimmer: "shimmer 1.6s infinite",
        floaty: "floaty 18s ease-in-out infinite",
        fadeUp: "fadeUp 0.5s cubic-bezier(0.22,1,0.36,1) both",
        flash: "flash 0.7s ease-out",
        gradient: "gradient 6s ease infinite",
        pulseDot: "pulseDot 1.8s ease-in-out infinite",
      },
    },
  },
  plugins: [],
};
export default config;
