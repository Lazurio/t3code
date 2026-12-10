#!/usr/bin/env node

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Builds a portable, branded static Lazurio Chat web bundle from a pinned Lazurio/t3code commit
// for consumption by Lazurio/lazurio-app-v2 without requiring a T3 Code release (decisions 0200,
// 0241, 0248). Emits `lazurio-chat-bundle.json` with deterministic sorted SHA-256 digests.

export const BUNDLE_SCHEMA = "lazurio.chat-bundle.v1";
export const BRIDGE_CONTRACT = "lazurio.remote-desktop-bridge.v2";
export const MANIFEST_FILENAME = "lazurio-chat-bundle.json";

const ROOT_ASSET_ATTR_PATTERN = /\b(?:src|href)=["']\/(?:assets|src)\//i;

export function validateBundleIndexHtml(html) {
  if (typeof html !== "string" || html.trim().length === 0) {
    throw new Error("Built Chat bundle index.html is empty.");
  }
  if (ROOT_ASSET_ATTR_PATTERN.test(html)) {
    throw new Error(
      "Built Chat bundle index.html still references root-absolute /assets/ or /src/ paths; build with T3CODE_WEB_BASE=./.",
    );
  }
  if (!/<title>\s*Lazurio Chat\b/i.test(html)) {
    throw new Error("Built Chat bundle index.html does not carry the Lazurio Chat title.");
  }
  if (/\bT3 Code\b/i.test(html)) {
    throw new Error("Built Chat bundle index.html contains forbidden T3 Code branding.");
  }
}

export async function collectBundleFiles(directory) {
  const entries = [];
  async function walk(currentDir, prefix) {
    const dirEntries = await NodeFSP.readdir(currentDir, { withFileTypes: true });
    dirEntries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of dirEntries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = NodePath.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, relativePath);
      } else if (entry.isFile() && relativePath !== MANIFEST_FILENAME) {
        const bytes = await NodeFSP.readFile(fullPath);
        const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        entries.push({ path: relativePath, bytes: bytes.byteLength, sha256 });
      }
    }
  }
  await walk(directory, "");
  entries.sort((left, right) => left.path.localeCompare(right.path));
  return entries;
}

export async function buildBundleManifest({ directory, sourceCommit }) {
  if (!/^[0-9a-f]{40}$/u.test(sourceCommit)) {
    throw new Error(`Expected 40-character git commit SHA, got: ${sourceCommit}`);
  }
  const indexPath = NodePath.join(directory, "index.html");
  const indexHtml = await NodeFSP.readFile(indexPath, "utf8");
  validateBundleIndexHtml(indexHtml);
  const files = await collectBundleFiles(directory);
  if (!files.some((file) => file.path === "index.html")) {
    throw new Error("Built Chat bundle is missing index.html.");
  }
  return {
    schema: BUNDLE_SCHEMA,
    bridgeContract: BRIDGE_CONTRACT,
    sourceCommit,
    entrypoint: "index.html",
    files,
  };
}

function parseArgs(argv) {
  let outDir = "apps/web/dist-lazurio-chat";
  let skipBuild = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") {
      const next = argv[i + 1];
      if (!next) throw new Error("--out requires a directory path");
      outDir = next;
      i += 1;
    } else if (arg === "--skip-build") {
      skipBuild = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { outDir, skipBuild };
}

function runCommand(command, args, options) {
  const result = NodeChildProcess.spawnSync(command, args, {
    stdio: "inherit",
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with status ${result.status}`);
  }
}

function resolveGitHead(repoRoot) {
  const result = NodeChildProcess.spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`Could not resolve git HEAD: ${result.stderr || result.status}`);
  }
  return result.stdout.trim();
}

async function main() {
  const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
  const { outDir, skipBuild } = parseArgs(process.argv.slice(2));
  const resolvedOut = NodePath.resolve(repoRoot, outDir);
  const webDist = NodePath.join(repoRoot, "apps/web/dist");

  if (!skipBuild) {
    const buildArgs = ["exec", "vp", "run", "--filter", "@t3tools/web", "build"];
    const isWindows = NodePath.sep === "\\";
    const pnpmCommand = isWindows ? "cmd.exe" : "pnpm";
    const pnpmArgs = isWindows ? ["/d", "/s", "/c", "pnpm", ...buildArgs] : buildArgs;
    runCommand(pnpmCommand, pnpmArgs, {
      cwd: repoRoot,
      env: {
        ...process.env,
        T3CODE_WEB_BASE: "./",
        T3CODE_WEB_SOURCEMAP: process.env.T3CODE_WEB_SOURCEMAP ?? "false",
      },
    });
  }

  if (resolvedOut !== webDist) {
    await NodeFSP.rm(resolvedOut, { recursive: true, force: true });
    await NodeFSP.mkdir(resolvedOut, { recursive: true });
    await NodeFSP.cp(webDist, resolvedOut, { recursive: true });
  }

  runCommand(
    process.execPath,
    [NodePath.join(repoRoot, "scripts/apply-lazurio-brand-assets.mjs"), resolvedOut],
    { cwd: repoRoot },
  );

  const sourceCommit = process.env.LAZURIO_CHAT_SOURCE_COMMIT?.trim() || resolveGitHead(repoRoot);
  const manifest = await buildBundleManifest({ directory: resolvedOut, sourceCommit });
  await NodeFSP.writeFile(
    NodePath.join(resolvedOut, MANIFEST_FILENAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  process.stdout.write(
    `Lazurio Chat bundle ready: ${resolvedOut} (${manifest.files.length} files, commit ${sourceCommit.slice(0, 7)})\n`,
  );
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isEntrypoint) {
  await main();
}
