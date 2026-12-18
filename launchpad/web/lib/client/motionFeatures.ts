// Framer Motion's animation + layout engine, split out so the site shell's LazyMotion can load it
// AFTER first paint (components/Providers.tsx). The shell uses the light `m` components; this is
// the part that makes them move (domMax: animations, exit, drag, and the Nav pill's layoutId).
import { domMax } from "framer-motion";
export default domMax;
