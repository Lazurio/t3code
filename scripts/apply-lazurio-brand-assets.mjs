#!/usr/bin/env node

import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Root decision 0200 (amended 2026-12-06): replace bundled upstream T3 icons in the built web
// client with Lazurio's own approved icons without touching upstream binary assets in Git.
const ICON_FILES = [
  "favicon.ico",
  "favicon-16x16.png",
  "favicon-32x32.png",
  "apple-touch-icon.png",
  "icon-192x192.png",
  "icon-512x512.png",
];

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const sourceDir = NodePath.join(repoRoot, "apps/web/src/lazurio/brand");
const targetDir = NodePath.resolve(repoRoot, process.argv[2] ?? "apps/server/dist/client");

await NodeFSP.mkdir(targetDir, { recursive: true });
await Promise.all(
  ICON_FILES.map((file) =>
    NodeFSP.copyFile(NodePath.join(sourceDir, file), NodePath.join(targetDir, file)),
  ),
);
