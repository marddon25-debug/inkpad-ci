// Gold rank badge for the top 3 of Trending now: a rendered 3D-style coin (inline SVG, no emoji font): a bevelled gold
// rim, a soft top light, a darker lower face and an embossed numeral. #1 is drawn slightly larger by the caller.
import { useId } from "react";

export function RankMedal({ n, size = 20, className }: { n: 1 | 2 | 3; size?: number; className?: string }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" role="img" aria-label={`Rank ${n}`} className={className} data-rank-medal={n}>
      <defs>
        <radialGradient id={`f${id}`} cx="40%" cy="32%" r="75%">
          <stop offset="0" stopColor="#FFF4C2" />
          <stop offset="0.35" stopColor="#F7D35C" />
          <stop offset="0.75" stopColor="#D49A1F" />
          <stop offset="1" stopColor="#9A6A0E" />
        </radialGradient>
        <linearGradient id={`r${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FFE9A0" />
          <stop offset="0.5" stopColor="#C88C16" />
          <stop offset="1" stopColor="#7A5208" />
        </linearGradient>
        <linearGradient id={`t${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#7A4E05" />
          <stop offset="1" stopColor="#4A2F02" />
        </linearGradient>
        <filter id={`s${id}`} x="-20%" y="-20%" width="140%" height="150%">
          <feDropShadow dx="0" dy="1.2" stdDeviation="1.1" floodColor="#000" floodOpacity="0.45" />
        </filter>
      </defs>
      <g filter={`url(#s${id})`}>
        <circle cx="16" cy="16" r="14" fill={`url(#r${id})`} />
        <circle cx="16" cy="16" r="11.2" fill={`url(#f${id})`} />
        <ellipse cx="13" cy="10.5" rx="6.5" ry="3.2" fill="#fff" opacity="0.35" />
      </g>
      <text x="16" y="21.2" textAnchor="middle" fontSize="14" fontWeight="800" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="#FFF3C4" opacity="0.55" dy="0.6">{n}</text>
      <text x="16" y="21.2" textAnchor="middle" fontSize="14" fontWeight="800" fontFamily="ui-sans-serif, system-ui, sans-serif" fill={`url(#t${id})`}>{n}</text>
    </svg>
  );
}

/** The gold row treatment for ranks 1-3 (border + soft glow), shared by the panel and the table. */
export const GOLD_ROW = "border border-[#E8B93A]/45 bg-gradient-to-r from-[#E8B93A]/[0.10] to-transparent shadow-[0_0_14px_-4px_rgba(232,185,58,0.55)]";
