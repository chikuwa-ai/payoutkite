import { chmod } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const outfile = path("../dist/bin.mjs");

await build({
  entryPoints: [path("../src/bin.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  tsconfig: path("../../../tsconfig.json"),
  banner: { js: "#!/usr/bin/env node" },
  legalComments: "inline",
  charset: "utf8",
});

await chmod(outfile, 0o755);
