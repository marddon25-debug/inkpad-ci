// A module resolve hook mapping the app's "@/..." path alias (tsconfig paths) to real files, so a
// node --test can import a lib module that uses "@/..." the way the bundler does. Not a *.test.mjs
// file, so the test glob never runs it; a test opts in with module.register(). "@/x" -> <web>/x.ts.
export async function resolve(specifier, context, next) {
  if (specifier.startsWith("@/")) {
    const url = new URL("../" + specifier.slice(2) + ".ts", import.meta.url);
    return { url: url.href, shortCircuit: true };
  }
  return next(specifier, context);
}
