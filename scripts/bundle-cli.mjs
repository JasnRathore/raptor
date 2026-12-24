#!/usr/bin/env node
/** Build a single-file, self-contained CLI release asset (dist-release/raptor-cli.js). */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const version = (process.env.RAPTOR_VERSION ?? pkg.version).trim().replace(/^v/i, "");
const outfile = path.resolve(root, process.env.RAPTOR_BUNDLE_OUT ?? path.join("dist-release", "raptor-cli.js"));
mkdirSync(path.dirname(outfile), { recursive: true });

await build({
  entryPoints: [path.join(root, "src", "cli.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile,
  define: { __RAPTOR_VERSION__: JSON.stringify(version) },
  legalComments: "none",
  logLevel: "info",
});

const bytes = readFileSync(outfile);
const hash = createHash("sha256").update(bytes).digest("hex");
console.log(`Bundled ${outfile} (${bytes.length} bytes, sha256 ${hash})`);
