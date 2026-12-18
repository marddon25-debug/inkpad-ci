// `node --import ./scripts/sn-server-register.mjs`: installs sn-server-hook.mjs (see there).
import { register } from "node:module";
register(new URL("./sn-server-hook.mjs", import.meta.url));
