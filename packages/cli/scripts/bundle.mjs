// Bundles the published @ctx-engineering/cue package: `cue` and `cued` with the private @cue/*
// workspace packages inlined. Third-party runtime deps stay external and are declared as real
// dependencies in packages/cli/package.json. Run after `npm run build` (it reads the tsc output).
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const cli = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(`${cli}/package.json`, "utf8"));
const external = Object.keys(pkg.dependencies).flatMap((name) => [name, `${name}/*`]);

rmSync(`${cli}/bundle`, { recursive: true, force: true });
await build({
  entryPoints: { cue: `${cli}/dist/cue.js`, cued: `${cli}/../daemon/dist/cued.js` },
  outdir: `${cli}/bundle`,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external,
  define: { __CUE_VERSION__: JSON.stringify(pkg.version) },
  logLevel: "warning",
});

// Fail if anything other than node builtins and declared deps is still imported.
for (const file of ["cue.js", "cued.js"]) {
  const text = readFileSync(`${cli}/bundle/${file}`, "utf8");
  for (const [, spec] of text.matchAll(/\bfrom\s*"([^"]+)"/g)) {
    const root = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
    if (!spec.startsWith("node:") && !pkg.dependencies[root]) throw new Error(`bundle/${file} imports undeclared ${spec}`);
  }
}
process.stdout.write(`bundled @ctx-engineering/cue ${pkg.version}: bundle/cue.js, bundle/cued.js\n`);
