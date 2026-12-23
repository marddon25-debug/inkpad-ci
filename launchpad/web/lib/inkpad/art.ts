// The addresses of INK Launcher's own pictures (public/ink-icons, public/ink-stills). ?v= is the mark of the very files:
// design/pack_icons.py writes it and scripts/inkpad-motion.test.mjs compares it with them. A browser may therefore keep a
// picture for a year (next.config.js), and a picture that changed has a new address. No imports: in-app paths, no basePath.
export const ART = "7602670d";
export const artOf = (path: string): string => `${path}?v=${ART}`;
