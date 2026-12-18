# UniPad launch brand kit

Logo: **Wave**. Custom "uni" lettering written as one pink wave, with a mint dot on the i.
Tagline: **Every chain. One launchpad.** Home: unipad.family

Every file uses the live Wave artwork as drawn (`public/unipad-mark.svg`, `unipad-wordmark.svg`, `unipad-icon.svg`
and the light-ground pair in `public/brand/unipad/`). Nothing was redrawn; only placement and size change.
Start with `brand-sheet.png` for the rules.

| Colour | Hex | Use |
|---|---|---|
| Pink | `#FF4FB0` | The wave and accents on ink |
| Mint | `#5EE9C5` | The i-dot, focus and positive states |
| Ink | `#0D0B24` | Brand ground; wordmark letters on light grounds |
| Paper | `#F5F3FF` | Wordmark letters and text on ink |
| Pink, light ground | `#C81F79` | The wave on white or paper |
| Mint, light ground | `#0B8A69` | The i-dot on white or paper |

Never use Uniswap's pinks `#FF007A` or `#FC72FF`, and never add anything unicorn-like.

## Brand sheet

| File | Size | Use |
|---|---|---|
| `brand-sheet.png` | 2000×3922 | One page covering the logo set, clear space, minimum size, palette with WCAG contrast, typography (DM Sans and JetBrains Mono), do's and don'ts, and backgrounds |

## logo/: master vectors

| File | Use |
|---|---|
| `unipad-mark.svg` | The mark on dark grounds (a copy of the live file) |
| `unipad-mark-light-bg.svg` | The mark on white or paper (#C81F79 / #0B8A69) |
| `unipad-mark-outlined.svg` | The same mark with the stroke converted to a filled outline, for tools that drop strokes (Figma import, cutters, embroidery). It matches the live mark to within anti-aliasing (28 edge pixels out of 262k at 512 px). |
| `unipad-wordmark.svg` | Wordmark on dark grounds (a copy of the live file) |
| `unipad-wordmark-light-bg.svg` | Wordmark on light grounds |
| `unipad-icon.svg` | App icon: the mark on a rounded ink square (a copy of the live file) |

## avatars/: profile pictures (PNG + SVG)

All of them are round-safe. The mark spans 58% of the side, and its farthest point (the dot) sits at 71% of the circle's radius, so circular crops never touch it.

| File | Size | Use |
|---|---|---|
| `x-avatar-400.png` / `.svg` | 400×400 | X / Twitter profile picture |
| `telegram-avatar-640.png` / `.svg` | 640×640 | Telegram channel, group or bot photo |
| `discord-avatar-512.png` / `.svg` | 512×512 | Discord server icon or bot avatar |
| `farcaster-avatar-1024.png` / `.svg` | 1024×1024 | Farcaster / Warpcast profile picture |

## banners/

| File | Size | Use |
|---|---|---|
| `x-header-1500x500.png` | 1500×500 | X header. The content starts at x=520, so the bottom-left area under the profile picture is empty. Nothing important sits within about 60 px of the top or bottom edge, where mobile crops. |
| `telegram-cover-1280x720.png` | 1280×720 | Telegram has no native channel header. Use this for the pinned welcome post, the invite or link preview, and the bot description picture. |
| `telegram-cover-640x360.png` | 640×360 | The same image at BotFather's description-picture size |
| `discord-banner-960x540.png` | 960×540 | Discord server banner. It only has large type, because Discord shows it small above the channel list. |
| `github-hero-1280x640.png` | 1280×640 | README hero and GitHub social preview (Settings → Social preview) |

## listing/: token, aggregator and wallet logos

| File | Size | Use |
|---|---|---|
| `unipad-logo-256-ink.png` / `.svg` | 256×256 | Square logo on ink: DexScreener, CoinGecko, CMC, wallet token lists. Full-bleed, no corner rounding, round-safe. |
| `unipad-logo-1024-ink.png` / `.svg` | 1024×1024 | The same at high resolution (CoinGecko/CMC forms, press) |
| `unipad-logo-256-transparent.png` / `.svg` | 256×256 | The mark on transparent in dark-ground colours, for dark UIs |
| `unipad-logo-1024-transparent.png` / `.svg` | 1024×1024 | The same at high resolution |
| `unipad-logo-256-transparent-light-bg.png` / `.svg` | 256×256 | The mark on transparent in light-ground colours, for white UIs |
| `unipad-logo-1024-transparent-light-bg.png` / `.svg` | 1024×1024 | The same at high resolution |
| `unipad-wordmark-transparent-dark-bg.png` | 1600×645 | Wordmark on transparent with paper letters, for dark backgrounds. Clear space is included. |
| `unipad-wordmark-transparent-light-bg.png` | 1600×645 | Wordmark on transparent with ink letters, for light backgrounds. Clear space is included. |

When a form takes a single logo and you can't tell what background it will be shown on, send the **ink** square. It reads on both white and dark backgrounds. The transparent dark-ground mark puts mint on white at 1.5:1.

## og/: link previews

| File | Size | Use |
|---|---|---|
| `og-x-card-1200x628.png` | 1200×628 | X `summary_large_image` card: the wordmark, the tagline and unipad.family |
| `og-tagline-chains-1200x630.png` | 1200×630 | Alternative OG image with the tagline and a strip of chain logos |

The chain strip is rendered from the app's own `components/ChainLogo.tsx` marks, with no external images. It shows 18 chains: Ethereum, Solana, Base, BNB Chain, Arbitrum, Sui, Aptos, Starknet, Arc, Avalanche, Polygon, Optimism, NEAR, TRON, Monad, HyperEVM, Robinhood Chain and Stellar. Two choices to know about:

- **Arc** uses ChainLogo's own non-gradient path, filled in paper colour, because its gradient disappears on ink.
- **Unichain** is left out on purpose. Its mark is Uniswap-family pink, and the brand has to stay clear of Uniswap.

## icons/: tiny assets

| File | Size | Use | Status |
|---|---|---|---|
| `favicon.ico` | 16 / 32 / 48 | Multi-size ICO with PNG entries: the live `unipad-16.png` and `unipad-32.png` plus a new 48 px rendered from `unipad-icon.svg` | Copied to `public/unipad-favicon.ico`. **Not yet linked.** |
| `favicon-48.png` | 48×48 | The 48 px entry on its own | n/a |
| `mask-icon.svg` | vector | Safari pinned-tab icon: one colour, filled paths only, no strokes | Copied to `public/unipad-mask-icon.svg`. **Not yet linked.** Link it as `<link rel="mask-icon" href="/unipad-mask-icon.svg" color="#FF4FB0">` |
| `apple-touch-icon-180.png` | 180×180 | Opaque, full-bleed version of the live apple-touch icon (see the note below) | Proposed replacement, **not linked** |

### Apple touch icon check

`public/unipad-180.png` is linked as the UniPad apple-touch icon in `app/(site)/unipad/page.tsx` and `components/UnipadSite.tsx`. It renders correctly, but its rounded corners are **transparent**. iOS applies its own corner mask and fills transparency with black, so the corners can show faint black slivers instead of ink. `icons/apple-touch-icon-180.png` is the same artwork on a full-bleed ink square, which is what Apple asks for. To use it, swap the file in. The live file has not been changed.

Also note: `public/favicon.ico` is Pad's icon, not UniPad's. A browser that asks for `/favicon.ico` directly on unipad.family gets Pad's. The page's `<link rel="icon">` tags point at UniPad files, so normal tabs are fine.

## Fonts

DM Sans (display and UI) and JetBrains Mono (numbers and addresses) are the app's own `next/font` files. The kit was rendered from the woff2 files in `.next/static/media`, with no font CDN. The wordmark is custom lettering, not type.
