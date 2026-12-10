import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  BRIDGE_CONTRACT,
  buildBundleManifest,
  BUNDLE_SCHEMA,
  MANIFEST_FILENAME,
  validateBundleIndexHtml,
} from "./build-lazurio-chat-bundle.mjs";

const SAMPLE_SHA = "2523ead41234567890abcdef1234567890abcdef";

NodeTest.test(
  "validateBundleIndexHtml accepts relative Lazurio Chat HTML and rejects root /assets/ or T3 branding",
  () => {
    NodeAssert.doesNotThrow(() =>
      validateBundleIndexHtml(
        '<!doctype html><html><head><title>Lazurio Chat</title><script type="module" src="./assets/index-abc.js"></script></head><body></body></html>',
      ),
    );

    NodeAssert.throws(
      () =>
        validateBundleIndexHtml(
          '<!doctype html><html><head><title>Lazurio Chat</title><script type="module" src="/assets/index-abc.js"></script></head></html>',
        ),
      /root-absolute/,
    );

    NodeAssert.throws(
      () =>
        validateBundleIndexHtml(
          '<!doctype html><html><head><title>T3 Code</title><script type="module" src="./assets/index-abc.js"></script></head></html>',
        ),
      /Lazurio Chat title/,
    );

    NodeAssert.throws(
      () =>
        validateBundleIndexHtml(
          "<!doctype html><html><head><title>Lazurio Chat</title></head><body>T3 Code</body></html>",
        ),
      /forbidden T3 Code branding/,
    );
  },
);

NodeTest.test(
  "buildBundleManifest emits deterministic sorted SHA-256 entries and excludes itself",
  async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "lazurio-chat-bundle-test-"));
    try {
      await NodeFSP.mkdir(NodePath.join(dir, "assets"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(dir, "index.html"),
        '<!doctype html><html><head><title>Lazurio Chat</title><script type="module" src="./assets/app.js"></script></head></html>',
        "utf8",
      );
      await NodeFSP.writeFile(NodePath.join(dir, "assets/app.js"), "console.log('ok');\n", "utf8");
      await NodeFSP.writeFile(NodePath.join(dir, MANIFEST_FILENAME), "stale\n", "utf8");

      const manifest = await buildBundleManifest({ directory: dir, sourceCommit: SAMPLE_SHA });
      NodeAssert.equal(manifest.schema, BUNDLE_SCHEMA);
      NodeAssert.equal(manifest.bridgeContract, BRIDGE_CONTRACT);
      NodeAssert.equal(manifest.sourceCommit, SAMPLE_SHA);
      NodeAssert.equal(manifest.entrypoint, "index.html");
      NodeAssert.deepEqual(
        manifest.files.map((file) => file.path),
        ["assets/app.js", "index.html"],
      );
      for (const file of manifest.files) {
        NodeAssert.match(file.sha256, /^[0-9a-f]{64}$/);
        NodeAssert.ok(file.bytes > 0);
      }
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  },
);

NodeTest.test("buildBundleManifest rejects a non-40-char lowercase hex commit SHA", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "lazurio-chat-bundle-sha-"));
  try {
    await NodeFSP.writeFile(
      NodePath.join(dir, "index.html"),
      "<!doctype html><html><head><title>Lazurio Chat</title></head></html>",
      "utf8",
    );
    for (const invalidSha of [
      "not-a-sha",
      SAMPLE_SHA.slice(0, 39),
      `${SAMPLE_SHA}0`,
      SAMPLE_SHA.toUpperCase(),
      `x${SAMPLE_SHA}`,
      `${SAMPLE_SHA}x`,
      "g".repeat(40),
    ]) {
      await NodeAssert.rejects(
        () => buildBundleManifest({ directory: dir, sourceCommit: invalidSha }),
        /40-character git commit SHA/,
      );
    }
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});
