// The owner's trader picks, shared by the copier (watch list seed) and the server's history backfill
// (lib/server/copytrade/history.ts backfills these first, on start). Pure data.
/** The owner's starting watch list (2026-10-27): long-hold traders whose shared buys are worth a look. */
export const OWNER_WATCH: { wallet: string; label: string }[] = [
  { wallet: "B5TrL7PsRUwCTL5bVcueieht5QchTw4TWLQDKqEaxEzi", label: "saphy" },
  { wallet: "DAEdBmTPEKM6xkwfzC3d411QUe6coKpkND6UURa4CvHC", label: "DAEd" },
  { wallet: "52C3HrxqBLMN7WFgkH2ZbFBwNqc48zxnycWXM2SYncRc", label: "52C3" },
  { wallet: "9mNdTGr1mw5KkFBwdBXXdYDWsHDsG6pruQFNqwuPBRxj", label: "9mNd" },
];
/** Seeded 2026-10-28 from the live all-traders board (~2 h) and the 7-day scan, at the owner's ask:
 *  watched for signals only (never copied, never auto-bought unless the user turns that on). */
export const LEADERBOARD_PICKS: { wallet: string; label: string; group: string; stats: string }[] = [
  { wallet: "7DQ3aNzyU7pkiTYyrDqG44upT5tpLJcpBg5o8juVQB6o", label: "7DQ3", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 7 trips · P&L +2.8 SOL · ROI 28% · hit 71% · 2x+ 0% · avg hold 701s · avg buy 1.43 SOL" },
  { wallet: "81ej3sr1GvmRiVRBoNiwMDosU8xuaHTUNm5rFBPtM7SJ", label: "81ej", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 10 trips · P&L +2.0 SOL · ROI 46% · hit 40% · 2x+ 10% · avg hold 517s · avg buy 0.12 SOL" },
  { wallet: "xyzfhxfy8NhfeNG3Um3WaUvFXzNuHkrhrZMD8dsStB6", label: "xyzf", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 4 trips · P&L +12.3 SOL · ROI 55% · hit 50% · 2x+ 25% · avg hold 76s · avg buy 1.48 SOL" },
  { wallet: "D4FgDCxTQeoLC4Vfh71EZmd4c6ouJ6oCrdsFSby5DPhG", label: "D4Fg", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 4 trips · P&L +6.6 SOL · ROI 121% · hit 50% · 2x+ 25% · avg hold 65s · avg buy 1.36 SOL" },
  { wallet: "FiV2DTduPBgPChj7SFBtB9KHUpyT7whk1ELYPzA5sn3H", label: "FiV2", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 4 trips · P&L +4.8 SOL · ROI 162% · hit 50% · 2x+ 50% · avg hold 91s · avg buy 0.75 SOL" },
  { wallet: "BMKS1cdazB167huiTozKB7578ytPd5TbBs47hXTfAe55", label: "BMKS", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 5 trips · P&L +5.9 SOL · ROI 95% · hit 40% · 2x+ 20% · avg hold 64s · avg buy 1.24 SOL" },
  { wallet: "EGayqwc4Jr9gfUTCZ6WVfC56GeUDrdWQ53dzmyryektj", label: "EGay", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 6 trips · P&L +3.5 SOL · ROI 90% · hit 50% · 2x+ 17% · avg hold 118s · avg buy 0.65 SOL" },
  { wallet: "4LoNr1LSvJwLKoEFHzCBX4UaA6nGzFjRWUEMHtGDrUxp", label: "4LoN", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 5 trips · P&L +2.8 SOL · ROI 66% · hit 80% · 2x+ 20% · avg hold 95s · avg buy 0.60 SOL" },
  { wallet: "2i2m4ZjpF3F519ffgFa9MU8Ak5rFBK8WiSkqJYqPBN72", label: "2i2m", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 5 trips · P&L +4.5 SOL · ROI 31% · hit 60% · 2x+ 20% · avg hold 98s · avg buy 1.47 SOL" },
  { wallet: "gzhw2PaiCtXzRfBocBq5QhuwKaRqhntygmofiGyEtgu", label: "gzhw", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 4 trips · P&L +3.8 SOL · ROI 50% · hit 50% · 2x+ 25% · avg hold 96s · avg buy 1.10 SOL" },
  { wallet: "HBTEfZabVfzJgYmEo2q2KBhSiWFS3fVvfP3bTLneTavc", label: "HBTE", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 4 trips · P&L +2.5 SOL · ROI 33% · hit 75% · 2x+ 25% · avg hold 77s · avg buy 1.25 SOL" },
  { wallet: "GNbYfwBaEbooU46p32LfMJkzEuBVqg6ejPyJ7gEbgf6L", label: "GNbY", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 11 trips · P&L +4.6 SOL · ROI 25% · hit 45% · 2x+ 9% · avg hold 48s · avg buy 0.45 SOL" },
  { wallet: "EoMtQqcVukVdvyPjV1fkboittjjd9bVUWfNXVqNuy6K1", label: "EoMt", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 5 trips · P&L +16.9 SOL · ROI 167% · hit 60% · 2x+ 40% · avg hold 327s · avg buy 1.45 SOL" },
  { wallet: "4rwpcP8VAkL6Hhp3SQtWqYab6hfZhZ5GME8tccU66YaC", label: "4rwp", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 5 trips · P&L +7.2 SOL · ROI 216% · hit 80% · 2x+ 40% · avg hold 62s · avg buy 0.67 SOL" },
  { wallet: "HHsa9yMaXin8dr3YjgGLnht4aokS3Dt8SCHuoUXjiDKB", label: "HHsa", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 5 trips · P&L +5.9 SOL · ROI 186% · hit 40% · 2x+ 40% · avg hold 187s · avg buy 0.63 SOL" },
  { wallet: "8sdCZNofxDUVTcUYBTcSERjng7Yi217YyHtAZesaturW", label: "8sdC", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 5 trips · P&L +6.3 SOL · ROI 56% · hit 40% · 2x+ 20% · avg hold 194s · avg buy 1.88 SOL" },
  { wallet: "2fEdyUcEJsVbchpyXzkk9BZBXYrLcF4h22yY5fDrH5nR", label: "2fEd", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 6 trips · P&L +5.0 SOL · ROI 63% · hit 50% · 2x+ 17% · avg hold 76s · avg buy 0.99 SOL" },
  { wallet: "A21wCG8HK3fQSFrb7YS8xwtn5Rn1ujDeMfpKF9TPHNVn", label: "A21w", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 9 trips · P&L +5.4 SOL · ROI 62% · hit 56% · 2x+ 11% · avg hold 61s · avg buy 0.86 SOL" },
  { wallet: "7pzzApRESXem1Lfv95x5afNb32nLfR72q3vq3sUDAYnt", label: "7pzz", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 8 trips · P&L +3.2 SOL · ROI 44% · hit 50% · 2x+ 13% · avg hold 68s · avg buy 0.43 SOL" },
  { wallet: "CPnKUPRLeuTP27mZixRUKyBmfoqwtWGJGzDgUgepjMsS", label: "CPnK", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 5 trips · P&L +5.0 SOL · ROI 42% · hit 80% · 2x+ 20% · avg hold 26s · avg buy 0.69 SOL" },
  { wallet: "GK22wWfaVUZoFjAbCpMoysLs7cMEQ8gn3Uy8QuZxXFRE", label: "GK22", group: "Leaderboard picks", stats: "live board ~2 h (2026-10-28): 6 trips · P&L +4.2 SOL · ROI 31% · hit 50% · 2x+ 17% · avg hold 35s · avg buy 0.67 SOL" },
  { wallet: "CCUcjek5p6DLoH2YNtjizxYhAnStXAQAGVxhp1cYJF7w", label: "el charto", group: "Leaderboard picks", stats: "7-day scan: 19 trips · P&L +37.7 SOL · hit 68% · 2x+ 21% · ~9 min holds" },
  { wallet: "CEUA7zVoDRqRYoeHTP58UHU6TR8yvtVbeLrX1dppqoXJ", label: "Tom", group: "Leaderboard picks", stats: "7-day scan: 9 trips · P&L +45.5 SOL · hit 33% · 2x+ 11% · ~12 min holds" },
  { wallet: "4BdKaxN8G6ka4GYtQQWk4G4dZRUTX2vQH9GcXdBREFUk", label: "Jijo", group: "Leaderboard picks", stats: "7-day scan: 29 trips · P&L +25.0 SOL · hit 66% · 2x+ 7% · ~2 min holds" },
];

/** Every wallet the owner picked, for the history backfill's first pass. */
export const PICK_WALLETS: string[] = [...new Set([...OWNER_WATCH, ...LEADERBOARD_PICKS].map((p) => p.wallet))];
