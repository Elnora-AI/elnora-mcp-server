/**
 * Sync or verify byte-for-byte SHA-256 parity of `src/registry/*.ts` against the
 * canonical zero-dependency capability registry in `elnora-cli/src/registry`.
 *
 * Usage:
 *   npm run registry:sync                         # copy from ../elnora-cli/src/registry
 *   npm run registry:sync -- --from <dir>         # copy from custom source directory
 *   npm run registry:check                        # verify SHA-256 parity (exit 1 on drift)
 *   npm run registry:check -- --from <dir>        # verify against custom source directory
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const DEST_DIR = join(REPO_ROOT, "src", "registry");
const DEFAULT_SOURCE_DIR = resolve(REPO_ROOT, "..", "elnora-cli", "src", "registry");

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function listTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => entry.endsWith(".ts") && !entry.endsWith(".d.ts") && statSync(join(dir, entry)).isFile())
    .sort();
}

function parseArgs(argv: string[]): { check: boolean; sourceDir: string } {
  let check = false;
  let fromArg: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--from" && argv[i + 1]) {
      fromArg = argv[i + 1];
      i++;
    } else if (arg === "--") {
      continue;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const sourceDir = fromArg ? resolve(process.cwd(), fromArg) : DEFAULT_SOURCE_DIR;
  return { check, sourceDir };
}

function main(): void {
  const { check, sourceDir } = parseArgs(process.argv.slice(2));

  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    console.error(`Error: Source registry directory not found: ${sourceDir}`);
    console.error("Pass --from <path-to-elnora-cli/src/registry> if the sibling checkout lives elsewhere.");
    process.exit(1);
  }

  const srcFiles = listTsFiles(sourceDir);
  if (srcFiles.length === 0) {
    console.error(`Error: No .ts files found in source registry directory: ${sourceDir}`);
    process.exit(1);
  }

  if (check) {
    const destFiles = listTsFiles(DEST_DIR);
    const srcSet = new Set(srcFiles);
    const destSet = new Set(destFiles);
    const missing = srcFiles.filter((f) => !destSet.has(f));
    const extra = destFiles.filter((f) => !srcSet.has(f));
    const mismatched: string[] = [];

    for (const file of srcFiles) {
      if (!destSet.has(file)) continue;
      const srcHash = sha256(readFileSync(join(sourceDir, file)));
      const destHash = sha256(readFileSync(join(DEST_DIR, file)));
      if (srcHash !== destHash) {
        mismatched.push(`${file} (src=${srcHash.slice(0, 12)}, local=${destHash.slice(0, 12)})`);
      }
    }

    if (missing.length > 0 || extra.length > 0 || mismatched.length > 0) {
      console.error("Registry parity check FAILED:");
      for (const f of missing) console.error(`  missing locally: ${f}`);
      for (const f of extra) console.error(`  extra locally:   ${f}`);
      for (const m of mismatched) console.error(`  hash mismatch:   ${m}`);
      console.error("Run 'npm run registry:sync' to update src/registry/ from the canonical source.");
      process.exit(1);
    }

    console.log(`Registry parity check PASSED (${srcFiles.length} files, exact SHA-256 match).`);
    return;
  }

  mkdirSync(DEST_DIR, { recursive: true });
  const srcSet = new Set(srcFiles);
  for (const existing of listTsFiles(DEST_DIR)) {
    if (!srcSet.has(existing)) {
      rmSync(join(DEST_DIR, existing));
    }
  }

  for (const file of srcFiles) {
    const bytes = readFileSync(join(sourceDir, file));
    writeFileSync(join(DEST_DIR, file), bytes);
    console.log(`  synced ${file} (${sha256(bytes).slice(0, 12)}, ${bytes.byteLength} bytes)`);
  }
  console.log(`Synced ${srcFiles.length} registry files into src/registry/.`);
}

main();
