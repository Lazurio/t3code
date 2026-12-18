// Contract for the Lazurio distribution files. Run with:
//   node --test scripts/lazurio-release-contract.test.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeTest from "node:test";

import {
  cliReleaseChannelOf,
  cliReleaseDownloadBaseUrl,
  cliReleaseIndexPageUrl,
  cliReleaseRepository,
} from "../packages/shared/src/cliRelease.ts";

const read = (path) => NodeFSP.readFile(path, "utf8");
const promptOverlay = [
  "apps/web/src/lazurio/LazurioPromptDraft.tsx",
  "apps/web/src/lazurio/promptDraft.test.ts",
  "apps/web/src/lazurio/promptDraft.ts",
  "apps/web/src/main.tsx",
  "apps/web/src/routes/_chat.tsx",
];
const environmentBrowserOverlay = [
  "apps/web/src/components/ChatView.tsx",
  "apps/web/src/components/RightPanelTabs.tsx",
  "apps/web/src/components/chat/ThreadServersPanel.tsx",
  "apps/web/src/lazurio/LazurioEnvironmentBrowser.browser.test.tsx",
  "apps/web/src/lazurio/LazurioEnvironmentBrowser.tsx",
  "apps/web/src/lazurio/LazurioNewTab.browser.test.tsx",
  "apps/web/src/lazurio/LazurioNewTab.test.ts",
  "apps/web/src/lazurio/LazurioNewTab.tsx",
  "apps/web/src/lazurio/LazurioNewTab.withoutElement.browser.test.tsx",
  "apps/web/src/lazurio/browserView.ts",
  "apps/web/src/lazurio/environmentBrowser.test.ts",
  "apps/web/src/lazurio/environmentBrowser.ts",
  "apps/web/src/lazurio/threadServersPanel.browser.test.tsx",
  "apps/web/src/lazurio/threadTabs.browser.test.ts",
  "apps/web/src/lazurio/threadTabs.test.ts",
  "apps/web/src/lazurio/threadTabs.ts",
  "apps/web/src/rightPanelStore.ts",
];
const [
  release,
  versionCheck,
  archives,
  ci,
  dockerfile,
  dockerignore,
  docs,
  updateSource,
  issueTemplate,
] = await Promise.all([
  read(".github/workflows/lazurio-release.yml"),
  read("scripts/lazurio-release-version.mjs"),
  read(".github/workflows/lazurio-cli-archives.yml"),
  read(".github/workflows/lazurio-fork-ci.yml"),
  read("Dockerfile.lazurio"),
  read(".dockerignore"),
  read("docs/operations/lazurio-fork-release.md"),
  read("apps/server/src/cli/update.ts"),
  read(".github/ISSUE_TEMPLATE/1-lazurio-chat.yml"),
]);

// The guard in lazurio-fork-ci.yml: under apps/, packages/ and scripts/ the overlay changes only the
// files on its allowlist and its own folders, apps/*/src/lazurio/, which pass whole.
const overlayFolder = /^apps\/[^/]+\/src\/lazurio\//;
const allowedUpstreamChanges = (/allowed_upstream_changes=\(\n([^]*?)\n\s*\)\n/.exec(ci)?.[1] ?? "")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith("#"));
const allowedUpstreamRemovalsSha256Matches = [
  ...ci.matchAll(/allowed_upstream_removals_sha256='([^']*)'/g),
];
const allowedUpstreamRemovalsSha256 = allowedUpstreamRemovalsSha256Matches[0]?.[1] ?? "";
const splitNullTerminatedBuffers = (raw) => {
  if (raw.length === 0) return [];
  NodeAssert.equal(raw[raw.length - 1], 0, "git diff -z output must end with a NUL delimiter");
  const entries = [];
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === 0) {
      entries.push(raw.subarray(start, i));
      start = i + 1;
    }
  }
  return entries;
};
const hashCanonicalPathSet = (pathBuffers) => {
  const sorted = [...pathBuffers].sort(Buffer.compare);
  const payload =
    sorted.length === 0
      ? Buffer.alloc(0)
      : Buffer.concat(sorted.flatMap((entry) => [entry, Buffer.from([0])]));
  return NodeCrypto.createHash("sha256").update(payload).digest("hex");
};
const readDeletedUpstreamPathBuffers = (upstreamSha) =>
  splitNullTerminatedBuffers(
    NodeChildProcess.execFileSync(
      "git",
      [
        "diff",
        "--no-renames",
        "--name-only",
        "--diff-filter=D",
        "-z",
        upstreamSha,
        "HEAD",
        "--",
        "apps",
        "packages",
        "scripts",
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    ),
  );
const overlayMayChange = (file) =>
  overlayFolder.test(file) || allowedUpstreamChanges.includes(file);

NodeTest.test("release is manual, gated, and never overwrites", () => {
  const triggers = release.slice(release.indexOf("\non:"), release.indexOf("\npermissions:"));
  NodeAssert.match(triggers, /workflow_dispatch:/);
  NodeAssert.doesNotMatch(triggers, /^ {2}(push|schedule|release|pull_request\w*):/m);
  NodeAssert.match(release, /^permissions:\n {2}contents: read\n {2}id-token: none/m);
  NodeAssert.match(release, /environment: lazurio-t3code-release/);
  NodeAssert.match(release, /test "\$RELEASE_CONTROL" = "reviewed-v1"/);
  NodeAssert.match(release, /test "\$GITHUB_REF" = "refs\/heads\/main"/);
  NodeAssert.match(release, /RELEASE_TAG: v\$\{\{ inputs\.version \}\}/);
  NodeAssert.match(
    release,
    /test "\$\(git rev-parse refs\/remotes\/origin\/main\)" = "\$SOURCE_SHA"/,
  );
  NodeAssert.match(
    release,
    /git rev-list --merges "\$UPSTREAM_SHA\.\.\$SOURCE_SHA" --count\)" = 0/,
  );
  // The base is the source's own (#69): an older upstream tag is an ancestor too.
  for (const name of ["UPSTREAM_TAG", "UPSTREAM_SHA"])
    NodeAssert.ok(
      release.includes(
        `test "$(sed -n 's/^  ${name}: //p' .github/workflows/lazurio-fork-ci.yml)" = "$${name}"`,
      ),
      `the release checks ${name} against the source's lazurio-fork-ci.yml`,
    );
  // Servers take the newest release on their own channel, so a release must be
  // the highest version on its channel; channels are compared as upstream derives them.
  NodeAssert.match(versionCheck, /cliReleaseChannelOf\(published\) !== channel\) continue;/);
  NodeAssert.match(versionCheck, /compareExactServiceVersions\(version, published\) <= 0/);
  NodeAssert.match(release, /already exists and will not be overwritten/);
  // After approval: live main must still be the source, and only the release
  // App, whose key is an environment secret, creates the tag.
  NodeAssert.match(release, /main moved away from \$SOURCE_SHA since dispatch/);
  NodeAssert.match(release, /vars\.LAZURIO_RELEASE_APP_ID != ''/);
  NodeAssert.match(release, /secrets\.LAZURIO_RELEASE_APP_PRIVATE_KEY != ''/);
  NodeAssert.match(release, /uses: actions\/create-github-app-token@[0-9a-f]{40}/);
  NodeAssert.match(
    release,
    /if: github\.repository == 'Lazurio\/t3code' \|\| github\.repository == 'Lazurio\/lazurio-chat'/,
  );
  NodeAssert.match(
    release,
    /owner: Lazurio\n {10}repositories: \$\{\{ github\.event\.repository\.name \}\}\n/,
  );
  NodeAssert.match(release, /GH_TOKEN: \$\{\{ steps\.release_app\.outputs\.token \}\}/);
  NodeAssert.match(release, /--method POST "repos\/\$GITHUB_REPOSITORY\/git\/refs"/);
  NodeAssert.doesNotMatch(release, /--force|LAZURIO_RELEASE_TAG_KEY|sshCommand/);
  NodeAssert.match(release, /--verify-tag/);
  NodeAssert.match(release, /uses: \.\/\.github\/workflows\/lazurio-cli-archives\.yml/);
  NodeAssert.match(release, /needs: \[verify, archives\]/);
  NodeAssert.match(release, /sha256sum t3-\*\.tar\.gz > SHA256SUMS/);
  NodeAssert.match(
    release,
    /subject-path: release-assets\/t3-\$\{\{ inputs\.version \}\}-linux-x64\.tar\.gz/,
  );
  NodeAssert.match(
    release,
    /subject-path: release-assets\/t3-\$\{\{ inputs\.version \}\}-darwin-arm64\.tar\.gz/,
  );
  NodeAssert.match(release, /grep -Fx 'T3CODE_CLIENT_SESSION_TTL=365d'/);
  NodeAssert.match(release, /base_path: "\/"/);
  NodeAssert.doesNotMatch(release, /:\s*latest\b/);
});

// The version check imports upstream code, so the release installs its locked dependencies first.
// Fork CI runs the same install and the check on every PR before its own full install, so an import
// the release's install does not cover fails a PR instead of a dispatched release.
NodeTest.test("fork CI runs the release's version check as the release runs it", () => {
  // Whole steps, so a condition or continue-on-error cannot slip in.
  const install =
    "      - name: Install the version check's locked dependencies\n" +
    "        run: pnpm install --frozen-lockfile --ignore-scripts --filter @t3tools/shared\n";
  const step = (workflow, name) => {
    const start = workflow.indexOf(`      - name: ${name}\n`);
    NodeAssert.notEqual(start, -1, name);
    // A step ends where the next step or its comment starts.
    const end = /\n {6}[-#]/.exec(workflow.slice(start + 1));
    return workflow.slice(start, end ? start + 1 + end.index + 1 : undefined).replace(/\n+$/, "\n");
  };
  const verify = release.slice(
    release.indexOf("\n  verify:\n"),
    release.indexOf("\n  archives:\n"),
  );
  NodeAssert.equal(step(verify, "Install the version check's locked dependencies"), install);
  NodeAssert.match(
    step(verify, "Refuse an existing or non-increasing version"),
    /\n {10}node scripts\/lazurio-release-version\.mjs "\$RUNNER_TEMP\/releases\.json"\n/,
  );
  NodeAssert.doesNotMatch(verify, /node --input-type|cache:|continue-on-error|^ {8}if:/m);
  NodeAssert.ok(
    verify.indexOf("Install the version check's") <
      verify.indexOf("Refuse an existing or non-increasing version"),
  );
  NodeAssert.equal(step(ci, "Install the version check's locked dependencies"), install);
  NodeAssert.equal(
    step(ci, "Run the release version check as the release runs it"),
    "      - name: Run the release version check as the release runs it\n" +
      "        run: node --test scripts/lazurio-release-version.test.mjs\n",
  );
  const order = [
    "      - name: Install pnpm\n",
    "      - name: Install the version check's locked dependencies\n",
    "      - name: Run the release version check as the release runs it\n",
    "      - name: Install locked dependencies\n",
  ].map((name) => ci.indexOf(name));
  NodeAssert.ok(order.every((at, index) => at !== -1 && (index === 0 || at > order[index - 1])));
  // Both runs use the same pnpm and Node.
  for (const pin of [
    "uses: pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86 # v6.0.10",
    "version: 12.14.0",
    "node-version: 26.13.1",
  ]) {
    NodeAssert.ok(verify.includes(pin), pin);
    NodeAssert.ok(ci.includes(pin), pin);
  }
});

// Only the two upstream channel shapes are releasable: stable X.Y.Z-lazurio.N and
// preview X.Y.Z-preview.YYYYMMDD.N, both on the exact upstream base X.Y.Z.
const versionPattern = new RegExp(/\[\[ "\$VERSION" =~ (\S+) \]\]/.exec(release)?.[1] ?? "(?!)");

NodeTest.test("release accepts only upstream stable-train and preview versions", () => {
  for (const version of ["0.0.43-lazurio.1", "0.0.43-lazurio.12", "0.0.43-preview.20260929.1"]) {
    NodeAssert.match(version, versionPattern, version);
    // The workflow's CHANNEL expression must agree with upstream's rule.
    const workflowChannel = version.includes("-preview.") ? "preview" : "stable";
    NodeAssert.equal(cliReleaseChannelOf(version), workflowChannel, version);
  }
  for (const version of [
    "0.0.43",
    "0.0.43-lazurio.0",
    "0.0.43-preview.20260929.0",
    "0.0.43-preview.2026092.1",
    "0.0.43-nightly.20260929.1",
    "0.0.43-lazurio.1+build",
  ]) {
    NodeAssert.doesNotMatch(version, versionPattern, version);
  }
  NodeAssert.match(release, /\[\[ "\$VERSION" == "\$\{UPSTREAM_TAG#v\}-"\* \]\]/);
  NodeAssert.match(
    release,
    /CHANNEL: \$\{\{ contains\(inputs\.version, '-preview\.'\) && 'preview' \|\| 'stable' \}\}/,
  );
});

NodeTest.test("the archive build accepts every releasable version and CI's -lazurio.0", () => {
  const archivePattern = new RegExp(/\[\[ "\$VERSION" =~ (\S+) \]\]/.exec(archives)?.[1] ?? "(?!)");
  for (const version of [
    "0.0.43-lazurio.0",
    "0.0.43-lazurio.1",
    "0.0.43-preview.20260929.1",
    "0.0.43-preview.20260929.12",
  ]) {
    NodeAssert.match(version, archivePattern, version);
  }
  for (const version of ["0.0.43", "0.0.43-nightly.20260929.1"]) {
    NodeAssert.doesNotMatch(version, archivePattern, version);
  }
});

NodeTest.test("the launcher smoke passes the real preview consent prompt in a TTY", () => {
  const prompt = /prompt = b"([^"]+)"/.exec(archives)?.[1];
  NodeAssert.ok(prompt, "the smoke must answer a named prompt");
  // The exact upstream prompt, so a changed prompt fails here instead of hanging in CI.
  NodeAssert.ok(updateSource.includes(`message: "${prompt}"`), prompt);
  NodeAssert.match(archives, /pid, fd = pty\.fork\(\)/);
  NodeAssert.match(archives, /\[\[ "\$VERSION" == \*-preview\.\* \]\] && expect_prompt=1/);
  NodeAssert.match(archives, /a stable target must not ask for preview consent/);
  NodeAssert.match(archives, /a preview target must ask for consent before installing/);
});

NodeTest.test("a preview is a GitHub pre-release and never latest; stable is latest", () => {
  NodeAssert.match(
    release,
    /if \[\[ "\$CHANNEL" == preview \]\]; then\n\s+channel_flags=\(--prerelease --latest=false\)\n\s+else\n\s+channel_flags=\(--latest\)\n/,
  );
  NodeAssert.match(release, /"\$\{channel_flags\[@\]\}"/);
  NodeAssert.match(release, /releases\/latest" --jq \.tag_name\)" != "\$RELEASE_TAG"/);
  NodeAssert.doesNotMatch(release, /^\s+--latest \\$/m);
});

// Root decision 0200 (amended 2026-12-06): Lazurio Chat is an unofficial fork based on the T3 Code
// source code, never using T3 Code's brand or icons. Its releases and image carry "Lazurio Chat"
// with a plain-text unofficial fork attribution and MIT license.
NodeTest.test("releases and the image carry Lazurio Chat with unofficial attribution", async () => {
  NodeAssert.match(release, /--title "Lazurio Chat \$RELEASE_TAG" \\\n/);
  const notes =
    /\n( +)\{\n([^]*?)\n\1\} > "\$RUNNER_TEMP\/RELEASE_NOTES\.md"/.exec(release)?.[2] ?? "";
  const lines = [...notes.matchAll(/^\s*echo "(.*)"$/gm)].map((match) => match[1]);
  NodeAssert.equal(
    lines[0],
    "Lazurio Chat ($RELEASE_TAG), an unofficial distribution based on the T3 Code $UPSTREAM_TAG",
  );
  NodeAssert.match(notes, /not affiliated with or endorsed by T3 Tools, Inc\./);
  NodeAssert.match(notes, /Lazurio Environments update to it from this release\."\n/);
  NodeAssert.doesNotMatch(notes, /\bMachines?\b|vanilla/i);
  NodeAssert.doesNotMatch(release, /vanilla/i);
  // The last lines of the notes: exact source, MIT license, and the brand-asset exception.
  NodeAssert.match(
    notes,
    /\n\s+echo "Source code: https:\/\/github\.com\/\$GITHUB_REPOSITORY\/tree\/\$SOURCE_SHA\. Licensed under the"\n\s+echo "MIT License, derived from T3 Code \(not affiliated with T3 Tools, Inc\.\), except the Lazurio"\n\s+echo "brand assets \(the Lazurio symbol, web icons, and Buddy's character\), which are not under it:"\n\s+echo "https:\/\/github\.com\/\$GITHUB_REPOSITORY\/blob\/\$SOURCE_SHA\/apps\/web\/src\/lazurio\/brand\/README\.md\."\n\s+echo "Each archive and the image include the upstream MIT LICENSE\."$/,
  );
  // Image metadata matches in both the release workflow and Dockerfile.lazurio.
  const expected = {
    title: "Lazurio Chat",
    description:
      "Lazurio Chat: an unofficial fork based on the T3 Code source code for Lazurio Environments",
    licenses: "MIT",
    vendor: "Lazurio",
  };
  const labelsOf = (pattern, source) =>
    Object.fromEntries([...source.matchAll(pattern)].map((match) => [match[1], match[2]]));
  const releaseLabels = labelsOf(/^ +org\.opencontainers\.image\.(\w+)=(.*)$/gm, release);
  const imageLabels = labelsOf(/org\.opencontainers\.image\.(\w+)="([^"]*)"/g, dockerfile);
  for (const [key, value] of Object.entries(expected)) {
    NodeAssert.equal(releaseLabels[key], value, `the release's ${key} label`);
    NodeAssert.equal(imageLabels[key], value, `Dockerfile.lazurio's ${key} label`);
  }
  NodeAssert.equal(releaseLabels.source, "https://github.com/${{ github.repository }}");
  NodeAssert.equal(releaseLabels.url, "https://github.com/${{ github.repository }}");
  NodeAssert.equal(imageLabels.source, "https://github.com/$SOURCE_REPOSITORY");
  NodeAssert.equal(imageLabels.url, "https://github.com/$SOURCE_REPOSITORY");
  // Issues and READMEs carry the unofficial fork notice.
  NodeAssert.match(issueTemplate, /^name: Lazurio Chat problem\n/);
  NodeAssert.match(
    issueTemplate,
    /Report problems with Lazurio Chat here, not to the T3 Code team\./,
  );
  for (const readmePath of ["README.md", ".github/README.md"]) {
    const readme = await read(readmePath);
    NodeAssert.match(readme, /Lazurio Chat/);
    NodeAssert.match(readme, /unofficial/i);
    NodeAssert.match(readme, /T3 Tools, Inc\./);
    NodeAssert.match(readme, /MIT License/);
  }
});

NodeTest.test("archives are built with upstream's own release steps", () => {
  NodeAssert.match(archives, /on:\n {2}workflow_call:/);
  NodeAssert.match(archives, /^permissions:\n {2}contents: read\n {2}id-token: none/m);
  NodeAssert.match(
    archives,
    /runs-on: \$\{\{ matrix\.key == 'darwin-arm64' && inputs\.darwin_runner \|\| 'ubuntu-24\.04' \}\}/,
  );
  // Only the release builds darwin-arm64 on its own Mac (Lazurio/t3code#218); the fork CI never
  // names a darwin runner, so no pull request's code runs on the machine that builds releases.
  // Hosted macOS takes no job here, so a pull request leaves darwin out and a push to main keeps it.
  NodeAssert.match(
    archives,
    /key: \$\{\{ fromJSON\(inputs\.darwin && '\["linux-x64","darwin-arm64"\]' \|\| '\["linux-x64"\]'\) \}\}/,
  );
  NodeAssert.match(archives, /darwin:\n(?: {8}.*\n)*? {8}default: true\n/);
  NodeAssert.match(ci, /darwin: \$\{\{ github\.event_name != 'pull_request' \}\}/);
  // The release never leaves darwin out: it passes no `darwin` input, so the default builds it.
  NodeAssert.doesNotMatch(release, /^ +darwin:/m);
  NodeAssert.match(archives, /darwin_runner:\n(?: {8}.*\n)*? {8}default: macos-15\n/);
  NodeAssert.match(
    release,
    /source_sha: \$\{\{ inputs\.source_sha \}\}\n(?: {6}#.*\n)* {6}darwin_runner: lazurio-release-macos\n/,
  );
  NodeAssert.doesNotMatch(ci, /darwin_runner/);
  NodeAssert.match(
    archives,
    /name: Launcher install linux-x64\n {4}needs: build\n(?: {4}#.*\n)* {4}if: \$\{\{ !cancelled\(\) \}\}\n/,
  );
  const stamp = archives.indexOf('node scripts/update-release-package-versions.ts "$VERSION"');
  NodeAssert.ok(stamp > 0 && stamp < archives.indexOf("vp run --filter t3 build"));
  NodeAssert.match(archives, /node apps\/server\/scripts\/cli\.ts build-exe/);
  NodeAssert.match(archives, /node scripts\/build-cli-archive\.ts/);
  // Since v0.1.5 the Linux archive's t3 finds its own libatomic through patchelf.
  const patchelf = archives.indexOf("sudo apt-get install -y patchelf");
  NodeAssert.ok(patchelf > 0 && patchelf < archives.indexOf("node scripts/build-cli-archive.ts"));
  NodeAssert.match(archives, /node scripts\/smoke-cli-archive\.ts .* --expect-version "\$VERSION"/);
  NodeAssert.match(archives, /T3CODE_RELEASE_BASE_URL=http:\/\/127\.0\.0\.1:8765/);
  NodeAssert.match(archives, /__service-preflight/);
  // Dictation's packages stay outside the bundle, so each archive must stage them.
  NodeAssert.match(
    archives,
    /TRANSCRIBE_NATIVE: \$\{\{ matrix\.key == 'darwin-arm64' && 'darwin-arm64-metal' \|\| 'linux-x64-cpu-vulkan' \}\}\n/,
  );
  NodeAssert.match(
    archives,
    /TRANSCRIBE_LIBRARY: \$\{\{ matrix\.key == 'darwin-arm64' && 'libtranscribe\.dylib' \|\| 'libtranscribe\.so' \}\}\n/,
  );
  NodeAssert.ok(
    archives.includes(
      'for file in node_modules/transcribe-cpp/package.json "$native/package.json" "$native/${{ env.TRANSCRIBE_LIBRARY }}"; do',
    ),
    "the archive check looks for transcribe-cpp, the native package and its library",
  );
  NodeAssert.match(
    archives,
    /grep -Fqx "\$stem\/\$file" "\$RUNNER_TEMP\/archive-files" \|\| \{[^}]*exit 1; \}/,
  );
  for (const source of [archives, release, ci]) {
    for (const [, action] of source.matchAll(/uses: ([^\s.][^\s]*)/g)) {
      NodeAssert.match(action, /@[0-9a-f]{40}$/, `${action} must be pinned by commit`);
    }
  }
});

NodeTest.test("CI is read-only and pins the exact upstream base", () => {
  NodeAssert.match(ci, /^permissions:\n {2}contents: read\n {2}id-token: none/m);
  NodeAssert.match(ci, /name: Server and web compatibility/);
  // The whole repository is linted with upstream's own script and rules (Lazurio/t3code#63).
  NodeAssert.match(ci, /\n {8}run: pnpm run lint\n/);
  NodeAssert.match(ci, /UPSTREAM_TAG: v0\.1\.14\n/);
  NodeAssert.match(ci, /UPSTREAM_SHA: c0eed7328db2609e5a535be704e90638aef1c111/);
  const upstreamVersion = /UPSTREAM_TAG: v(\S+)/.exec(ci)?.[1];
  NodeAssert.match(
    ci,
    new RegExp(`version: ${upstreamVersion?.replaceAll(".", "\\.")}-lazurio\\.0\\n`),
  );
  // The image's own entrypoint, command and user serve the web client, and dictation's native
  // library resolves from transcribe-cpp inside it.
  NodeAssert.match(ci, /docker run --detach --network none lazurio\/t3code:ci\)"/);
  NodeAssert.match(ci, /fetch\("http:\/\/127\.0\.0\.1:3773\/"\)/);
  NodeAssert.match(ci, /\[ "\$state" != "true 0" \]/);
  NodeAssert.match(
    ci,
    /createRequire\(manifest\)\.resolve\("@transcribe-cpp\/linux-x64-cpu-vulkan\/package\.json"\)/,
  );
  NodeAssert.match(ci, /if \(!existsSync\(library\)\) throw/);
});

// Upstream pins Node exactly (engines.node) and refuses a native CLI built on another, and pnpm's
// version comes from packageManager. CI, the release and the image build use exactly those, so an
// upstream bump fails here, in the rebuild, rather than in a job that installs the wrong tools.
NodeTest.test("CI, the release and the image use upstream's exact Node and pnpm", async () => {
  const pkg = JSON.parse(await read("package.json"));
  const node = pkg.engines?.node;
  const pnpm = /^pnpm@(\S+)$/.exec(pkg.packageManager ?? "")?.[1];
  NodeAssert.match(node ?? "", /^\d+\.\d+\.\d+$/, "engines.node must be an exact version");
  NodeAssert.ok(pnpm, "packageManager must name pnpm");
  const escape = (value) => value.replaceAll(".", "\\.");
  for (const workflow of [ci, release]) {
    NodeAssert.match(workflow, new RegExp(`\\n {10}node-version: ${escape(node)}\\n`));
    NodeAssert.doesNotMatch(workflow, new RegExp(`node-version: (?!${escape(node)}\\n)`));
  }
  NodeAssert.match(ci, new RegExp(`\\n {10}version: ${escape(pnpm)}\\n`));
  for (const workflow of [ci, release]) {
    NodeAssert.match(
      workflow,
      new RegExp(`NODE_BASE_IMAGE=node:${escape(node)}-bookworm@sha256:[0-9a-f]{64}`),
    );
    NodeAssert.match(workflow, new RegExp(`PNPM_VERSION=${escape(pnpm)}\\b`));
  }
  // The archives take Node from package.json through setup-vp; an override would build the native
  // CLI on another Node, which upstream's build refuses.
  NodeAssert.doesNotMatch(archives, /VP_NODE_VERSION/);
  NodeAssert.match(archives, /node-version-file: package\.json/);
});

// Fork CI tests what the overlay changes, from the diff against the exact upstream base, plus a fixed
// gate: directories whose tests import overlay seams unchanged, upstream's project tests (through the
// decorated project service), the server browser's engine test and the React Compiler check. A
// workflow edit that drops one of these paths fails here.
const oldTestGate = [
  "apps/server/src/auth",
  "apps/server/src/cli/config.test.ts",
  "apps/server/src/lazurio",
  "apps/server/src/preview/ServerBrowserPage.test.ts",
  "apps/server/src/project/ProjectService.test.ts",
  "apps/server/src/serverSettings.test.ts",
  "apps/web/src/lazurio",
  "apps/web/src/reactCompilerCoverage.test.ts",
];

NodeTest.test(
  "CI runs the tests of everything the overlay changes and of the fixed gate",
  async () => {
    NodeAssert.match(
      ci,
      /git diff --name-only --diff-filter=d "\$UPSTREAM_SHA\.\.HEAD" -- '\*\.ts' '\*\.tsx'/,
    );
    // Every test file the overlay adds or changes, and upstream's own tests beside each file it
    // changes, browser tests included.
    NodeAssert.match(ci, /\*\.test\.ts \| \*\.test\.tsx\) echo "\$file" ;;/);
    NodeAssert.match(
      ci,
      /for test in "\$\{file%\.\*\}"\.test\.ts "\$\{file%\.\*\}"\.test\.tsx "\$\{file%\.\*\}"\.\*\.test\.ts "\$\{file%\.\*\}"\.\*\.test\.tsx; do/,
    );
    // Every test under each gate path, whatever the diff says; a path that is gone or holds no tests
    // fails the step.
    const gate = (/\n\s+gate=\(\n([^]*?)\n\s*\)\n/.exec(ci)?.[1] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    for (const path of oldTestGate) {
      NodeAssert.ok(gate.includes(path), `the test gate must keep ${path}`);
    }
    for (const path of gate) {
      await NodeFSP.access(path);
    }
    NodeAssert.match(ci, /for path in "\$\{gate\[@\]\}"; do/);
    NodeAssert.match(
      ci,
      /gated="\$\(git ls-files -- "\$path" \| grep -E '\\\.test\\\.tsx\?\$' \|\| true\)"/,
    );
    NodeAssert.match(ci, /if \[ -z "\$gated" \]; then[^]*?exit 1/);
    // Each package runs its files with its own test script, and any failure fails the step.
    NodeAssert.match(ci, /\(cd "\$package" && pnpm run test "\$\{files\[@\]\}"\) \|\| status=1/);
    NodeAssert.match(ci, /exit "\$status"/);
    NodeAssert.match(ci, /node --test scripts\/lazurio-release-contract\.test\.mjs/);
  },
);

// The dictation check (rebuild decision A12): for a published release, each platform's archive is
// verified against SHA256SUMS and its attestation, then served as published, without transcribe-cpp
// and without its native library. It only reads the release; the model is the catalog's own.
NodeTest.test(
  "the dictation check serves each published archive with and without dictation",
  async () => {
    const check = await read(".github/workflows/lazurio-dictation-check.yml");
    const catalog = JSON.parse(await read("apps/server/src/speech/catalog.json"));
    const triggers = check.slice(check.indexOf("\non:"), check.indexOf("\npermissions:"));
    NodeAssert.deepEqual(
      [...triggers.matchAll(/^ {2}(\w+):/gm)].map((match) => match[1]),
      ["workflow_dispatch", "pull_request"],
    );
    NodeAssert.match(
      triggers,
      /pull_request:\n {4}paths:\n {6}- \.github\/workflows\/lazurio-dictation-check\.yml\n$/,
    );
    NodeAssert.match(
      check,
      /^permissions:\n {2}contents: read\n {2}attestations: read\n {2}id-token: none\n\n/m,
    );
    NodeAssert.equal(check.match(/permissions:/g)?.length, 1, "no job widens the permissions");
    NodeAssert.doesNotMatch(check, /uses:|secrets\./);
    // Both platforms, with the native package each archive stages.
    for (const [key, runner, native] of [
      ["linux-x64", "ubuntu-24\\.04", "linux-x64-cpu-vulkan"],
      ["darwin-arm64", "macos-15", "darwin-arm64-metal"],
    ]) {
      NodeAssert.match(
        check,
        new RegExp(`key: ${key}\\n {12}runner: ${runner}\\n {12}native: ${native}\\n`),
      );
      NodeAssert.match(archives, new RegExp(`'${native}'`));
    }
    // The published archive, checked against the release's own sums and attestation.
    NodeAssert.match(
      check,
      /gh release download "v\$version" --repo "\$REPO" --pattern "\$archive" --pattern SHA256SUMS/,
    );
    NodeAssert.match(check, /shasum -a 256 -c expected/);
    NodeAssert.match(check, /gh attestation verify "\$archive" --repo "\$REPO"/);
    NodeAssert.ok(check.includes('test "$("$root/t3" --version)" = "t3 v$version"'));
    for (const [, command, subcommand] of check.matchAll(/\bgh (\w+) (\w+)/g)) {
      NodeAssert.ok(
        ["release list", "release download", "attestation verify"].includes(
          `${command} ${subcommand}`,
        ),
        `the dictation check must not run gh ${command} ${subcommand}`,
      );
    }
    // The model is the catalog's entry, downloaded at its pinned revision and checked by hash.
    const env = (name) => new RegExp(`\\n {2}${name}: (\\S+)\\n`).exec(check)?.[1];
    const model = catalog.models.find((entry) => entry.id === env("MODEL_ID"));
    NodeAssert.ok(model, "MODEL_ID is a catalog model");
    NodeAssert.equal(env("MODEL_REVISION"), model.revision);
    NodeAssert.equal(env("MODEL_FILE"), model.filename);
    NodeAssert.equal(env("MODEL_SHA256"), model.sha256);
    NodeAssert.match(
      check,
      /"https:\/\/huggingface\.co\/\$MODEL_ID\/resolve\/\$MODEL_REVISION\/\$MODEL_FILE"/,
    );
    NodeAssert.match(
      check,
      /echo "\$MODEL_SHA256 {2}\$RUNNER_TEMP\/model\/\$MODEL_FILE" \| shasum -a 256 -c -/,
    );
    // Three cases; the server must keep answering in each, and dictation must work only in the first.
    NodeAssert.match(check, /for mode in normal no-transcribe-cpp no-native-library; do/);
    NodeAssert.match(check, /no-transcribe-cpp\) rm -rf "\$tree\/node_modules\/transcribe-cpp" ;;/);
    NodeAssert.match(
      check,
      /no-native-library\) rm -rf "\$tree\/node_modules\/@transcribe-cpp\/\$NATIVE" ;;/,
    );
    NodeAssert.ok(
      check.includes(
        'for code in "$root_before" "$voice" "$root_after"; do [ "$code" = 200 ] || ok=0; done',
      ),
    );
    NodeAssert.ok(check.includes('[ "$alive" = running ] || ok=0'));
    NodeAssert.ok(check.includes('for code in "$prepare" "$first" "$second"; do'));
    NodeAssert.match(check, /exit "\$failed"\n$/);
  },
);

// The upstream watch (runbook "Nové stabilní vydání upstreamu", stage 1): once a day it compares
// upstream's newest stable release with the base of main and opens the rebuild's tracking issue
// from the runbook's template, or comments once on the open one. It reads upstream's public
// releases and this repository's files and writes only issues here, with this repository's token.
NodeTest.test("the upstream watch reads upstream and writes only the rebuild's issue", async () => {
  const watch = await read(".github/workflows/lazurio-upstream-watch.yml");
  const triggers = watch.slice(watch.indexOf("\non:"), watch.indexOf("\npermissions:"));
  NodeAssert.deepEqual(
    [...triggers.matchAll(/^ {2}(\w+):/gm)].map((match) => match[1]),
    ["schedule", "workflow_dispatch"],
  );
  NodeAssert.match(watch, /^permissions:\n {2}contents: read\n {2}issues: write\n\n/m);
  NodeAssert.equal(watch.match(/permissions:/g)?.length, 1, "no job widens the permissions");
  NodeAssert.match(watch, /if: github\.repository == 'Lazurio\/t3code'/);
  NodeAssert.doesNotMatch(watch, /uses:/);
  NodeAssert.deepEqual(
    [...new Set([...watch.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]))],
    ["GITHUB_TOKEN"],
  );
  // Reads: main's base as CI declares it, and upstream's stable releases only.
  NodeAssert.match(watch, /sed -n 's\/\^ {2}UPSTREAM_TAG: \/\/p'/);
  NodeAssert.match(ci, /^ {2}UPSTREAM_TAG: v\d+\.\d+\.\d+$/m);
  NodeAssert.match(
    watch,
    /gh release list --repo pingdotgg\/t3code --exclude-drafts --exclude-pre-releases/,
  );
  // Writes: an issue or a comment in this repository, nothing else.
  const allowed = new Set([
    "api",
    "release list",
    "issue list",
    "issue view",
    "issue create",
    "issue comment",
  ]);
  for (const [, command, subcommand] of watch.matchAll(/\bgh (\w+)(?: (\w+))?/g)) {
    const used = command === "api" ? command : `${command} ${subcommand}`;
    NodeAssert.ok(allowed.has(used), `the watch must not run gh ${used}`);
  }
  NodeAssert.doesNotMatch(
    watch,
    /gh api[^\n]*(--method|-X\b|--field|--raw-field|-f\b|-F\b|--input)/,
  );
  NodeAssert.doesNotMatch(watch, /\bgit (push|tag)\b/);
  // The issue it opens or finds is the runbook's: the same title, and the runbook's template.
  const title = "Přestavba na upstream T3 Code";
  NodeAssert.ok(watch.includes(`startswith("${title} ")`), "it finds the open issue by title");
  NodeAssert.ok(watch.includes(`--title "${title} $latest"`), "it opens the issue by title");
  NodeAssert.ok(docs.includes(`\`${title} vX.Y.Z\``), "the runbook names the same title");
  for (const marker of ["<!-- rebuild-issue:start -->", "<!-- rebuild-issue:end -->"]) {
    NodeAssert.equal(docs.split(`\n${marker}\n`).length, 2, `the runbook has ${marker} once`);
    NodeAssert.ok(watch.includes(`/^${marker}$/`), `the watch reads the template from ${marker}`);
  }
});

// The watch's own script, run with stand-ins for gh and git: an upstream tag that does not resolve to
// exactly one commit stops it before any issue write, and a tag that does opens the issue.
NodeTest.test(
  "the upstream watch writes no issue unless upstream's tag is one commit",
  async () => {
    const watch = await read(".github/workflows/lazurio-upstream-watch.yml");
    const block = /\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(watch)?.[1];
    NodeAssert.ok(block, "the watch has its script");
    const script = block
      .split("\n")
      .map((line) => line.slice(10))
      .join("\n");
    const dir = await NodeFSP.mkdtemp("/tmp/lazurio-watch-");
    await NodeFSP.writeFile(`${dir}/ci.yml`, ci);
    await NodeFSP.writeFile(`${dir}/runbook.md`, docs);
    // gh: main's lazurio-fork-ci.yml and the runbook from the repository, a newer upstream stable,
    // no open rebuild issue, and every issue write recorded. git: ls-remote answers $LS_REMOTE.
    const standIns = `
gh() {
  case "$1" in
    api) case "$2" in *lazurio-fork-ci.yml*) cat "$STAND_INS/ci.yml" ;; *lazurio-fork-release.md*) cat "$STAND_INS/runbook.md" ;; esac ;;
    release) echo "v9.9.9" ;;
    issue) case "$2" in list) echo "" ;; *) printf '%s\n' "gh $*" >> "$STAND_INS/writes" ;; esac ;;
  esac
}
git() { if [ "$1" = ls-remote ]; then printf '%s' "$LS_REMOTE"; fi; }
`;
    const run = async (lsRemote) => {
      await NodeFSP.rm(`${dir}/writes`, { force: true });
      const result = NodeChildProcess.spawnSync("bash", ["-c", standIns + script], {
        env: {
          PATH: process.env.PATH,
          STAND_INS: dir,
          REPO: "Lazurio/t3code",
          LS_REMOTE: lsRemote,
        },
        encoding: "utf8",
      });
      const writes = await read(`${dir}/writes`).catch(() => "");
      return { status: result.status, writes };
    };
    for (const missing of ["", "deadbeef\trefs/tags/v9.9.9\n"]) {
      const result = await run(missing);
      NodeAssert.notEqual(result.status, 0, "an unresolved tag fails the run");
      NodeAssert.equal(result.writes, "", "and writes no issue");
    }
    // A lightweight tag is its commit; an annotated tag's commit is its peeled line, never the
    // tag object.
    const commit = "c".repeat(40);
    for (const answer of [
      `${commit}\trefs/tags/v9.9.9\n`,
      `${"d".repeat(40)}\trefs/tags/v9.9.9\n${commit}\trefs/tags/v9.9.9^{}\n`,
    ]) {
      const resolved = await run(answer);
      NodeAssert.equal(resolved.status, 0);
      NodeAssert.match(resolved.writes, /^gh issue create /);
      NodeAssert.equal(resolved.writes.match(/^gh issue /gm)?.length, 1, "one issue written");
      NodeAssert.ok(resolved.writes.includes(`\`${commit}\``), "the issue names the tag's commit");
      NodeAssert.ok(!resolved.writes.includes("d".repeat(40)), "never the tag object");
    }
    await NodeFSP.rm(dir, { recursive: true, force: true });
  },
);

NodeTest.test("image is root-served, non-root, and self-checks its terminal", () => {
  NodeAssert.match(
    dockerfile,
    /node scripts\/update-release-package-versions\.ts "\$PACKAGE_VERSION"/,
  );
  NodeAssert.match(dockerfile, /pnpm install --frozen-lockfile/);
  NodeAssert.match(dockerfile, /pnpm --filter t3 deploy --prod --legacy --ignore-scripts/);
  NodeAssert.match(dockerfile, /lazurio-pty-ok/);
  NodeAssert.match(dockerfile, /T3CODE_CLIENT_SESSION_TTL=365d/);
  NodeAssert.match(dockerfile, /USER 10001:10001/);
  NodeAssert.match(dockerfile, /CMD \["serve", "--host", "127\.0\.0\.1"\]/);
});

// Upstream's MIT LICENSE travels with every copy, and the web client bundled in archives and OCI
// images carries Lazurio's own icons (never upstream's T3 icons).
NodeTest.test(
  "the image and the archives carry the MIT licence and Lazurio web icons",
  async () => {
    const [lazurioFavicon, upstreamFavicon, applyScript] = await Promise.all([
      NodeFSP.readFile("apps/web/src/lazurio/brand/favicon.ico"),
      NodeFSP.readFile("assets/prod/t3-black-web-favicon.ico"),
      read("scripts/apply-lazurio-brand-assets.mjs"),
    ]);
    NodeAssert.ok(lazurioFavicon.length > 0);
    NodeAssert.notEqual(Buffer.compare(lazurioFavicon, upstreamFavicon), 0);
    for (const icon of [
      "favicon.ico",
      "favicon-16x16.png",
      "favicon-32x32.png",
      "apple-touch-icon.png",
      "icon-192x192.png",
      "icon-512x512.png",
    ]) {
      NodeAssert.ok(applyScript.includes(`"${icon}"`), `apply script copies ${icon}`);
      const stat = await NodeFSP.stat(`apps/web/src/lazurio/brand/${icon}`);
      NodeAssert.ok(stat.size > 0, `Lazurio icon ${icon} exists`);
    }
    const applyIcons = "node scripts/apply-lazurio-brand-assets.mjs apps/server/dist/client";
    // The image: Lazurio icons after the server build and before deploy, LICENSE beside it.
    const iconsInImage = dockerfile.indexOf(applyIcons);
    NodeAssert.ok(dockerfile.indexOf("pnpm exec vp run --filter t3 build") < iconsInImage);
    NodeAssert.ok(iconsInImage < dockerfile.indexOf("pnpm --filter t3 deploy"));
    NodeAssert.match(dockerfile, /^COPY LICENSE \/opt\/lazurio-t3\/LICENSE$/m);
    for (const source of [ci, release]) {
      NodeAssert.match(source, /\/opt\/lazurio-t3\/LICENSE \| cmp - LICENSE/);
      NodeAssert.match(
        source,
        /\/opt\/lazurio-t3\/dist\/client\/favicon\.ico \| cmp - apps\/web\/src\/lazurio\/brand\/favicon\.ico/,
      );
    }
    // The archives: Lazurio icons before packing, LICENSE appended beside the executable.
    const iconsInArchive = archives.indexOf(applyIcons);
    NodeAssert.ok(archives.indexOf("vp run --filter t3 build") < iconsInArchive);
    NodeAssert.ok(iconsInArchive < archives.indexOf("node scripts/build-cli-archive.ts"));
    NodeAssert.match(
      archives,
      /tar -rf "release-cli\/\$stem\.tar" -C "\$RUNNER_TEMP\/cli-licence" "\$stem\/LICENSE"/,
    );
    NodeAssert.match(
      archives,
      /tar -xzOf "release-cli\/\$stem\.tar\.gz" "\$stem\/LICENSE" \| cmp - LICENSE/,
    );
    NodeAssert.match(
      archives,
      /"\$stem\/client\/favicon\.ico" \| cmp - apps\/web\/src\/lazurio\/brand\/favicon\.ico/,
    );
    NodeAssert.ok(
      archives.indexOf("| cmp - LICENSE") < archives.indexOf("node scripts/smoke-cli-archive.ts"),
    );
  },
);

// T3 is served at the root of its own hostname, with no mount path. No build sets a hosted app
// variable: VITE_HOSTED_APP_CHANNEL is no name but switches the web client into app.t3.codes mode,
// where it stops treating its own server as the primary environment. The distribution's name is in
// its releases and its image (above), and the app's name comes from its stage label.
NodeTest.test("T3 is served at the root, and no build sets a hosted app variable", () => {
  for (const source of [release, archives, ci, dockerfile]) {
    NodeAssert.doesNotMatch(source, /T3CODE_BASE_PATH|VITE_HOSTED_APP_/);
  }
  NodeAssert.match(docs, /v kořeni vlastního hostname/);
});

NodeTest.test("the image build context excludes local state and secrets", () => {
  const patterns = new Set(
    dockerignore
      .split("\n")
      .map((line) => line.trim().replace(/\/$/, ""))
      .filter((line) => line.length > 0 && !line.startsWith("#")),
  );
  for (const pattern of [
    ".git",
    ".t3",
    ".env*",
    "**/.env*",
    ".npmrc",
    ".netrc",
    "**/node_modules",
  ]) {
    NodeAssert.ok(patterns.has(pattern), `.dockerignore must exclude ${pattern}`);
  }
});

NodeTest.test("the Alpha image menu covers inline images and the expanded keyboard target", () => {
  for (const file of [
    "ExpandedImageDialog.tsx",
    "ExpandedImageDialog.browser.test.tsx",
    "ZoomableImage.tsx",
  ]) {
    NodeAssert.ok(overlayMayChange(`apps/web/src/components/chat/${file}`), file);
  }
  NodeAssert.deepEqual(
    allowedUpstreamChanges
      .filter((entry) => entry.startsWith("apps/web/src/components/media/"))
      .sort(),
    [
      "apps/web/src/components/media/MediaActions.test.tsx",
      "apps/web/src/components/media/MediaActions.tsx",
    ],
  );
});

NodeTest.test("the overlay changes only listed upstream files and its own folders", async () => {
  NodeAssert.match(
    ci,
    /git diff --no-renames --name-only --diff-filter=d "\$UPSTREAM_SHA\.\.HEAD"/,
  );
  NodeAssert.match(ci, /grep -E '\^\(apps\|packages\|scripts\)\/'/);
  NodeAssert.match(ci, /grep -vE '\^apps\/\[\^\/\]\+\/src\/lazurio\/'/);
  NodeAssert.match(ci, /grep -vxF -f <\(printf '%s\\n' "\$\{allowed_upstream_changes\[@\]\}"\)/);
  NodeAssert.match(ci, /if \[ -n "\$unexpected" \]; then[^]*?exit 1/);
  NodeAssert.doesNotMatch(ci, /allowed_upstream_removals=\(/);
  const removalGuardMatch =
    /actual_removals="\$\(\n([^]*?)\n\s*\)"\n\s*if \[ "\$\{actual_removals%% \*\}" != "\$allowed_upstream_removals_sha256" \]; then\n([^]*?)\n\s*fi/.exec(
      ci,
    );
  NodeAssert.ok(
    removalGuardMatch,
    "the guard must hash the canonical deleted upstream path set and fail closed on mismatch",
  );
  const removalPipeline = removalGuardMatch[1] ?? "";
  const removalFailBody = removalGuardMatch[2] ?? "";
  NodeAssert.match(
    removalPipeline,
    /git diff --no-renames --name-only --diff-filter=D -z \\\n\s*"\$UPSTREAM_SHA" HEAD -- apps packages scripts \|/,
  );
  NodeAssert.match(removalPipeline, /LC_ALL=C sort -z \|/);
  NodeAssert.match(removalPipeline, /\bsha256sum\b/);
  NodeAssert.doesNotMatch(
    removalPipeline,
    /\|\|\s*true/,
    "the removal guard pipeline must never swallow git/sort/sha256sum errors",
  );
  NodeAssert.match(
    removalFailBody,
    /git diff --no-renames --name-status --diff-filter=D \\\n\s*"\$UPSTREAM_SHA" HEAD -- apps packages scripts >&2/,
  );
  NodeAssert.match(removalFailBody, /\bexit 1\b/);
  const list = /allowed_upstream_changes=\(\n([^]*?)\n\s*\)\n/.exec(ci)?.[1];
  NodeAssert.ok(list, "the guard must declare allowed_upstream_changes");
  const lines = list.split("\n").map((line) => line.trim());
  NodeAssert.match(lines[0] ?? "", /^# \S/, "the allowlist must open with a reason");
  NodeAssert.ok(allowedUpstreamChanges.length > 0);
  for (const entry of allowedUpstreamChanges) {
    // Exact files only: no globs, directories or patterns, and none in the overlay's own folders.
    NodeAssert.match(entry, /^(apps|packages|scripts)\/[\w./-]+\.[a-z0-9]+$/, entry);
    NodeAssert.doesNotMatch(entry, /[*?[\]{}]|\.\.|\/$/, entry);
    NodeAssert.doesNotMatch(entry, overlayFolder, entry);
    await NodeFSP.access(entry);
  }
  NodeAssert.equal(
    new Set(allowedUpstreamChanges).size,
    allowedUpstreamChanges.length,
    "allowlist entries must be unique",
  );
  // The overlay's own folders pass whole only because upstream has nothing there.
  const upstreamSha = /UPSTREAM_SHA: ([0-9a-f]{40})/.exec(ci)?.[1];
  NodeAssert.ok(upstreamSha);
  NodeAssert.equal(
    allowedUpstreamRemovalsSha256Matches.length,
    1,
    "the guard must declare allowed_upstream_removals_sha256 exactly once",
  );
  NodeAssert.match(
    allowedUpstreamRemovalsSha256,
    /^[0-9a-f]{64}$/,
    "allowed_upstream_removals_sha256 must be a 64-char lowercase SHA-256 hex digest",
  );
  const deletedPathBuffers = readDeletedUpstreamPathBuffers(upstreamSha);
  const deletedPaths = deletedPathBuffers.map((entry) => entry.toString("utf8"));
  NodeAssert.equal(deletedPaths.length, 5, "expected exact reviewed upstream deletion count");
  NodeAssert.equal(
    hashCanonicalPathSet(deletedPathBuffers),
    allowedUpstreamRemovalsSha256,
    "deleted upstream paths must match the reviewed canonical SHA-256 digest",
  );
  NodeAssert.equal(
    new Set(deletedPaths).size,
    deletedPaths.length,
    "deleted upstream paths must be unique",
  );
  for (const entry of deletedPaths) {
    NodeAssert.match(entry, /^(apps|packages|scripts)\/[\w./-]+\.[a-z0-9]+$/, entry);
    NodeAssert.doesNotMatch(entry, /[*?[\]{}]|\.\.|\/$/, entry);
    NodeAssert.doesNotMatch(entry, overlayFolder, entry);
    NodeAssert.ok(
      !allowedUpstreamChanges.includes(entry),
      `${entry} must not appear in both allowlists`,
    );
    NodeAssert.doesNotThrow(() =>
      NodeChildProcess.execFileSync("git", ["cat-file", "-e", `${upstreamSha}:${entry}`]),
    );
    await NodeAssert.rejects(
      () => NodeFSP.access(entry),
      (error) => error?.code === "ENOENT",
      `${entry} must be removed from disk`,
    );
  }
  const upstreamApps = NodeChildProcess.execFileSync(
    "git",
    ["ls-tree", "-r", "--name-only", upstreamSha, "--", "apps"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const upstreamAppFiles = upstreamApps.split("\n").filter((file) => file.length > 0);
  NodeAssert.deepEqual(
    upstreamAppFiles.filter((file) => overlayFolder.test(file)),
    [],
  );
  // Behavioral proof: any extra deletion, replacement (same count), or omission changes the digest.
  const deletedSet = new Set(deletedPaths);
  const extraUpstreamPath = upstreamAppFiles.find(
    (file) => !deletedSet.has(file) && !overlayFolder.test(file),
  );
  NodeAssert.ok(extraUpstreamPath, "expected an existing upstream app path for negative proof");
  await NodeFSP.access(extraUpstreamPath);
  const extraPathBuffer = Buffer.from(extraUpstreamPath, "utf8");
  NodeAssert.notEqual(
    hashCanonicalPathSet([...deletedPathBuffers, extraPathBuffer]),
    allowedUpstreamRemovalsSha256,
    "adding one extra deleted upstream path must fail the removal digest guard",
  );
  NodeAssert.notEqual(
    hashCanonicalPathSet([...deletedPathBuffers.slice(1), extraPathBuffer]),
    allowedUpstreamRemovalsSha256,
    "replacing one deleted upstream path (preserving count) must fail the removal digest guard",
  );
  NodeAssert.notEqual(
    hashCanonicalPathSet(deletedPathBuffers.slice(1)),
    allowedUpstreamRemovalsSha256,
    "omitting one reviewed deleted upstream path must fail the removal digest guard",
  );
  NodeAssert.notEqual(
    hashCanonicalPathSet([]),
    allowedUpstreamRemovalsSha256,
    "an empty deleted path set must not match the reviewed digest",
  );
});

// Lazurio/t3code#30: an Update moves only the launcher's active version, and an older `t3` writes
// into a database a newer server does not read. Once the launcher activated it, the server points
// `t3` at its own runtime under upstream's rules for `t3 update`, never while the trial can still roll
// back. The seam is one call in server.ts, right after activation.
NodeTest.test(
  "after an Update the user's t3 follows the version the launcher activated",
  async () => {
    const [server, link] = await Promise.all(
      ["apps/server/src/server.ts", "apps/server/src/lazurio/launcherLink.ts"].map(read),
    );
    NodeAssert.match(
      server,
      /yield\* awaitActivation;\n\s*\/\/ Lazurio\/t3code#30[^\n]*\n\s*yield\* repointLauncherLink\(\{/,
    );
    NodeAssert.equal(server.match(/repointLauncherLink\(/g)?.length, 1);
    NodeAssert.match(link, /import \{ repointLauncher \} from "\.\.\/cli\/update\.ts";/);
    NodeAssert.match(link, /resolveLauncherPath,\n\} from "\.\.\/cloud\/pinnedRuntime\.ts";/);
    NodeAssert.match(link, /if \(!input\.managed \|\| platform === "win32"\) return \[\];/);
    NodeAssert.match(
      link,
      /if \(state\?\.activeVersion !== version \|\| state\.update\?\.status === "pending"\) return \[\];/,
    );
    NodeAssert.ok(overlayMayChange("apps/server/src/server.ts"));
  },
);

// Lazurio/t3code#22: a shell on an Environment lacks the drop-in's T3CODE_RELEASE_REPOSITORY, and
// upstream's X.Y.Z ranks above X.Y.Z-lazurio.N, so `t3 update` installed upstream over the
// distribution. The default is the distribution's own releases (the update notice, `t3 update`, the
// service install, the Update and the install scripts); an explicit variable still names another.
NodeTest.test("the distribution installs and updates from Lazurio/t3code by default", async () => {
  for (const unset of [undefined, "", "  "]) {
    NodeAssert.equal(cliReleaseRepository(unset), "Lazurio/t3code");
  }
  NodeAssert.equal(cliReleaseRepository("pingdotgg/t3code"), "pingdotgg/t3code");
  // The index and the downloads follow the same repository.
  NodeAssert.equal(
    cliReleaseIndexPageUrl(1),
    "https://api.github.com/repos/Lazurio/t3code/releases?per_page=100&page=1",
  );
  NodeAssert.equal(
    cliReleaseDownloadBaseUrl("0.1.0-lazurio.4"),
    "https://github.com/Lazurio/t3code/releases/download/v0.1.0-lazurio.4",
  );
  NodeAssert.equal(
    cliReleaseDownloadBaseUrl("0.1.0", undefined, "pingdotgg/t3code"),
    "https://github.com/pingdotgg/t3code/releases/download/v0.1.0",
  );
  // The install scripts carry their own copy of the default.
  const [installSh, installPs1] = await Promise.all(
    ["scripts/install.sh", "scripts/install.ps1"].map(read),
  );
  NodeAssert.match(installSh, /\nrepo="\$\{T3CODE_RELEASE_REPOSITORY:-Lazurio\/t3code\}"\n/);
  NodeAssert.match(
    installPs1,
    /\n\$repo = if \(\$env:T3CODE_RELEASE_REPOSITORY\) \{ \$env:T3CODE_RELEASE_REPOSITORY\.Trim\(\) \} else \{ "Lazurio\/t3code" \}\n/,
  );
  for (const file of [
    "packages/shared/src/cliRelease.ts",
    "scripts/install.sh",
    "scripts/install.ps1",
  ]) {
    NodeAssert.ok(overlayMayChange(file), file);
  }
});

// Row 4 (Lazurio/t3code#30): a Lazurio web client is served by the server it updates, so its own
// version is no target: every offer of an update reads the mismatch's targetVersion, and no web
// source reads clientVersion. Since v0.1.3 the composer has no "update available" notice
// (pingdotgg/t3code#25401); the sidebar's update button targets an advertised release without npm.
NodeTest.test("every update the web offers targets the release its server advertises", async () => {
  const webSources = (await NodeFSP.readdir("apps/web/src", { recursive: true })).filter(
    (file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file),
  );
  const clientVersionReaders = [];
  for (const file of webSources) {
    if (/\.clientVersion\b/.test(await read(`apps/web/src/${file}`)))
      clientVersionReaders.push(file);
  }
  NodeAssert.deepEqual(clientVersionReaders, []);
  const files = [
    "apps/web/src/components/chat/useSystemComposerBanners.tsx",
    "apps/web/src/components/settings/SavedEnvironmentRows.tsx",
    "apps/web/src/components/settings/ConnectionsSettings.tsx",
    "apps/web/src/components/chat/useAutoBalanceUpdateBanner.tsx",
    "apps/web/src/components/sidebar/updateEverything.logic.ts",
    "apps/web/src/components/sidebar/useUpdateEverything.ts",
    "apps/web/src/components/sidebar/UpdateEverythingDialog.tsx",
  ];
  const [banners, rows, connections, balance, everything, useEverything, dialog] =
    await Promise.all(files.map(read));
  NodeAssert.equal(banners.match(/versionMismatch\.targetVersion/g)?.length, 1);
  NodeAssert.equal(rows.match(/versionMismatch\.targetVersion/g)?.length, 2);
  NodeAssert.equal(connections.match(/[mM]ismatch\.targetVersion/g)?.length, 3);
  NodeAssert.match(balance, /mismatch!\.targetVersion/);
  NodeAssert.match(everything, /const advertised = advertisedServerUpdateVersion\(config\);/);
  NodeAssert.match(everything, /targetVersion: machineTarget,/);
  // Since v0.1.6 no update waits for npm (pingdotgg/t3code#27847), so an advertised release needs
  // no exception on its way to the server.
  NodeAssert.doesNotMatch(everything, /waitForNpm/);
  NodeAssert.doesNotMatch(useEverything, /waitForNpm/);
  // Review of Lazurio/t3code#144: each server's own target in the dialog.
  NodeAssert.match(
    everything,
    /targetVersion:\n\s+app === "server" && server\.targetVersion !== version \? server\.targetVersion : null,/,
  );
  NodeAssert.match(dialog, /\{row\.targetVersion\}/);
  // Resumption is upstream's again: every server a protocol-2 client reaches is 0.0.46 or later,
  // advertises threadRestartContinuation and prepares the continuation on a graceful stop.
  NodeAssert.match(
    everything,
    /continuesThreads: config\.settings\.continueThreadsAfterServerUpdate === true,/,
  );
  // useUpdateEverything.ts is upstream's own again since v0.1.5.
  for (const file of files.filter((file) => !file.endsWith("/useUpdateEverything.ts")))
    NodeAssert.ok(overlayMayChange(file), file);
  NodeAssert.ok(!overlayMayChange("apps/web/src/components/sidebar/useUpdateEverything.ts"));
});

// Lazurio/t3code#35: the Lazurio shell opens Chat with a prompt id and an Organization login in the
// link; the overlay fetches the text from its own origin and leaves it unsent in a new thread's
// composer. The seam is two lines in upstream files.
NodeTest.test("the prompt hand-off overlay keeps its seam and never sends", async () => {
  const [main, chatLayout, promptDraft, component] = await Promise.all(
    [
      "apps/web/src/main.tsx",
      "apps/web/src/routes/_chat.tsx",
      "apps/web/src/lazurio/promptDraft.ts",
      "apps/web/src/lazurio/LazurioPromptDraft.tsx",
    ].map(read),
  );
  // The link leaves the address before the router or the pairing read it.
  const capture = main.indexOf("\ncaptureLazurioPromptLink();\n");
  NodeAssert.ok(capture > 0, "main.tsx must capture the prompt link");
  // Since v0.1.3 appInit.tsx makes the history and the router inside startAppServices().
  NodeAssert.ok(
    capture < main.indexOf("startAppServices()"),
    "capture before the app's services make the router",
  );
  // The chat layout, which renders only once the environment is signed in, opens it.
  NodeAssert.match(chatLayout, /<LazurioPromptDraft \/>/);
  // Text only from this origin's /.lazurio/prompts/<id>, never from the link.
  NodeAssert.match(
    promptDraft,
    /new URL\(`\/\.lazurio\/prompts\/\$\{encodeURIComponent\(link\.id\)\}`, origin\)/,
  );
  NodeAssert.match(promptDraft, /credentials: "same-origin"/);
  NodeAssert.match(promptDraft, /redirect: "error"/);
  NodeAssert.match(component, /origin: window\.location\.origin/);
  // Nothing here can start a turn: it only writes the composer draft.
  for (const source of [promptDraft, component]) {
    NodeAssert.doesNotMatch(source, /turn\.start|startTurn|dispatchCommand|queuedMessage|onSend/);
  }
  NodeAssert.match(component, /\.setPrompt\(draftId, text\)/);
  // A prompt that does not open says so in the person's language (Lazurio/t3code#75).
  NodeAssert.match(
    component,
    /stackedThreadToast\(\{ type: "error", \.\.\.failedPromptDraftText\(prefersCzech\(\)\) \}\)/,
  );
  // Upstream's pairing page reloads the tab after sign-in (pingdotgg/t3code#9785), so the link waits in this tab's
  // sessionStorage, briefly and for one read: its id and Organization, never the text.
  NodeAssert.match(
    promptDraft,
    /new URLSearchParams\(\{\s*\[PROMPT_PARAM\]: linked\.id,\s*\[ORGANIZATION_PARAM\]: linked\.organization,\s*\[STORED_LINK_EXPIRES\]: String\(now \+ STORED_LINK_LIFETIME_MS\),\s*\}\)/,
  );
  NodeAssert.match(promptDraft, /\(\) => window\.sessionStorage,/);
  NodeAssert.doesNotMatch(promptDraft, /localStorage/);
  // Every overlay file is the overlay's own or a reviewed allowlist entry.
  for (const file of promptOverlay) {
    NodeAssert.ok(overlayMayChange(file), file);
  }
});

// Buddy's window in the avatar's frame (plan LZD-0033): the gateway alone says who frames Buddy's
// origin. The seam is the static handler's frame headers; the overlay's test is http.test.ts's.
NodeTest.test("Buddy's pages leave framing to the gateway through their seam", async () => {
  const http = await read("apps/server/src/http.ts");
  NodeAssert.match(http, /import \{ framedByGateway \} from "\.\/lazurio\/buddyFraming\.ts";/);
  NodeAssert.match(
    http,
    /isHtml && !\(yield\* framedByGateway\(config\.lazurioBuddyOrigin, url\.value\)\)\s*\? SPA_FRAME_HEADERS/,
  );
  NodeAssert.equal(http.match(/\.\.\.frameHeaders,/g)?.length, 2);
  NodeAssert.doesNotMatch(http, /isHtml \? SPA_FRAME_HEADERS/);
  for (const file of ["apps/server/src/http.ts", "apps/server/src/http.test.ts"])
    NodeAssert.ok(overlayMayChange(file), file);
});

// LazurioPlatform F51: with T3CODE_LAZURIO_FOLDER, Chat starts in the Environment's Lazurio Folder.
// Its code lives in apps/*/src/lazurio/; the upstream files keep only the hooks below, each a few
// lines, so a rebuild on a new upstream tag that loses or moves one fails here. Without the
// variable each hook leaves upstream's behaviour as it is (the overlay's own tests prove that).
NodeTest.test("the managed Lazurio Folder keeps its seams", async () => {
  const files = {
    bin: "apps/server/src/binCli.ts",
    cliConfig: "apps/server/src/cli/config.ts",
    runtime: "apps/server/src/orchestration-v2/runtimeLayer.ts",
    guards: "apps/server/src/lazurio/managedFolderGuards.ts",
    vcs: "apps/server/src/vcs/VcsProvisioningService.ts",
    startup: "apps/server/src/serverRuntimeStartup.ts",
    settings: "apps/server/src/serverSettings.ts",
    recommendation: "apps/server/src/lazurio/modelRecommendation.ts",
    recommendationRoute: "apps/server/src/lazurio/modelRecommendationRoute.ts",
    ws: "apps/server/src/ws.ts",
    contractsServer: "packages/contracts/src/server.ts",
    palette: "apps/web/src/components/CommandPalette.tsx",
    sidebar: "apps/web/src/components/Sidebar.tsx",
    hero: "apps/web/src/components/chat/DraftHeroHeadline.tsx",
    firstRun: "apps/web/src/components/onboarding/FirstRunGate.tsx",
    newThread: "apps/web/src/hooks/useHandleNewThread.ts",
    gitActions: "apps/web/src/components/GitActionsControl.tsx",
    welcome: "apps/web/src/routes/welcome.tsx",
    messageRows: "apps/web/src/components/chat/TimelineUserMessageRow.tsx",
    promptLinks: "apps/web/src/lazurio/managedPromptLinks.ts",
    server: "apps/server/src/server.ts",
    composerSend: "apps/web/src/components/chat/useComposerSend.ts",
    starPrompt: "apps/web/src/lazurio/starPrompt.ts",
    notifications: "apps/web/src/components/ThreadNotificationCoordinator.tsx",
  };
  const source = Object.fromEntries(
    await Promise.all(Object.entries(files).map(async ([key, file]) => [key, await read(file)])),
  );
  const before = (text, first, second, message) => {
    const at = text.indexOf(first);
    NodeAssert.ok(at >= 0 && at < text.indexOf(second), message);
  };

  // Server: `t3 lazurio`, the config, the startup adoption and the guards.
  NodeAssert.match(source.bin, /import \{ lazurioCommand \} from "\.\/lazurio\/cli\.ts";/);
  NodeAssert.match(source.bin, /\n\s+lazurioCommand,\n/);
  before(
    source.cliConfig,
    "const managedFolder = yield* resolveManagedFolderConfig;",
    "ServerConfig.deriveServerPaths(baseDir, devUrl",
    "the Folder is checked before the server's directories exist",
  );
  NodeAssert.match(source.cliConfig, /\n\s+\.\.\.managedFolder,\n\s+\};\n\n\s+return config;/);
  // The guards are decorators where upstream builds the services every transport reaches: the project
  // service, the orchestrator (every command), the provider session manager (every agent session) and
  // T3's project folders, each built once, through its guard.
  NodeAssert.match(
    source.runtime,
    /import \* as LazurioManagedFolder from "\.\.\/lazurio\/managedFolderGuards\.ts";/,
  );
  NodeAssert.match(
    source.runtime,
    /export const layerProjectService = LazurioManagedFolder\.guardProjects\(ProjectService\.layer\)\.pipe\(/,
  );
  // The managed Folder's guard wraps the message-client recorder directly, inside the record of
  // who acted (row 27), which only records what the guards let through.
  NodeAssert.match(
    source.runtime,
    /const layerOrchestratorProvided = LazurioActingSenders\.recordSteps\(\n\s+LazurioManagedFolder\.guardCommands\(LazurioMessageClients\.recordClients\(Orchestrator\.layer\)\),\n\)\.pipe\(/,
  );
  NodeAssert.match(
    source.runtime,
    /const layerProviderSessionManagerProvided = LazurioManagedFolder\.guardTurns\(\s*ProviderSessionManager\.layer,?\s*\)\.pipe\(/,
  );
  NodeAssert.match(
    source.runtime,
    /const layerManagedProjectFoldersProvided = LazurioManagedFolder\.guardScratch\(\s*ManagedProjectFolders\.layer,?\s*\)\.pipe\(/,
  );
  for (const service of [
    "ProjectService",
    "Orchestrator",
    "ProviderSessionManager",
    "ManagedProjectFolders",
  ]) {
    NodeAssert.equal(
      source.runtime.match(new RegExp(`\\b${service}\\.layer\\b`, "g"))?.length,
      1,
      `${service}.layer is built once, through its guard`,
    );
  }
  // Nor does it triage: triage compares against upstream's source without the overlay and since
  // v0.1.6 drafts an issue there (Lazurio/t3code#147). Its one construction goes through the guard.
  NodeAssert.match(
    source.server,
    /LazurioManagedFolder\.guardTriage\(TriageService\.layer\.pipe\(Layer\.provide\(GitVcsDriver\.layer\)\)\)/,
  );
  NodeAssert.equal(source.server.match(/\bTriageService\.layer\b/g)?.length, 1);
  NodeAssert.match(
    source.guards,
    /if \(lazurioFolder === undefined\) return triage;\n\s+return TriageService\.TriageService\.of\(\{\n\s+prepare: Effect\.fn\("LazurioManagedFolder\.prepareTriage"\)\(\(\) =>\n\s+Effect\.fail\(/,
  );
  // A Lazurio Environment never asks for a star on upstream's repository (pingdotgg/t3code#27832):
  // the one count of a sent prompt goes through the overlay's check.
  NodeAssert.match(source.composerSend, /\n\s+recordPromptSentOutsideLazurio\(environmentId\);\n/);
  NodeAssert.doesNotMatch(source.composerSend, /\brecordPromptSent\(/);
  NodeAssert.match(
    source.starPrompt,
    /if \(config\?\.lazurioFolder !== undefined\) return;\n\s+void recordPromptSent\(environmentId\);/,
  );
  // A refused command is never decided and a refused turn never opens a session: upstream's
  // dispatch and open run only when the guard refuses nothing. A project is created or adopted
  // only for the Folder, and the server offers no Scratch folder to any client. Since v0.1.3 each
  // decorator is an Effect.fn with its own span (effectFnOpportunity is an error).
  NodeAssert.match(
    source.guards,
    /dispatch: Effect\.fn\("LazurioManagedFolder\.dispatch"\)\(\(command\) =>\n\s+Effect\.flatMap\(\n\s+commandRefusal\(command, \{ isFolderProject, isInFolderRoot, isBuddyThread \}\),\n\s+\(refusal\) =>\n\s+refusal === null\n\s+\? orchestrator\.dispatch\(command\)/,
  );
  NodeAssert.match(
    source.guards,
    /open: Effect\.fn\("LazurioManagedFolder\.openSession"\)\(\(input\) =>\n\s+Effect\.flatMap\(guard\.turnRefusal\(input\.runtimePolicy\.cwd\), \(refusal\) =>\n\s+refusal === null\n\s+\? sessions\.open\(input\)/,
  );
  NodeAssert.match(
    source.guards,
    /create: Effect\.fn\("LazurioManagedFolder\.createProject"\)\(\(input\) =>\n\s+Effect\.flatMap\(inFolder\(input\), projects\.create\),/,
  );
  NodeAssert.match(
    source.guards,
    // Only the startup bootstraps, so only it can make Buddy's project (LZD-0033); create cannot.
    /bootstrap: Effect\.fn\("LazurioManagedFolder\.bootstrapProject"\)\(\(input\) =>\n\s+Effect\.flatMap\(inFolderOrBuddy\(input\), projects\.bootstrap\),/,
  );
  // Buddy's project's threads never sound, toast or notify: every read of hidden threads in the
  // coordinator is the list-hidden set (since v0.1.10 the file is upstream's rewrite).
  NodeAssert.equal(
    source.notifications.match(/environmentThreadShells\.listHiddenThreadKeysAtom/g)?.length,
    3,
  );
  NodeAssert.doesNotMatch(source.notifications, /environmentThreadShells\.hiddenThreadKeysAtom/);
  NodeAssert.match(source.guards, /scratchRoot: Effect\.succeedNone,/);
  NodeAssert.match(source.vcs, /const lazurioFolderGuard = yield\* makeFolderGuard;/);
  before(
    source.vcs,
    "yield* lazurioFolderGuard.repositoryRefusal(input.cwd);",
    "driver.initRepository(input)",
    "the Folder is refused before any driver initializes a repository",
  );
  NodeAssert.match(
    source.startup,
    /runStartupPhase\(\s*"lazurio\.project",\s*ensureManagedFolderProject\./,
  );
  NodeAssert.match(source.startup, /\.\.\.welcomeBase,\n\s+\.\.\.managedWelcome,\n/);
  NodeAssert.doesNotMatch(source.startup, /lazurioFolder/);
  NodeAssert.match(source.settings, /readonly updateSettingsWith\?: \(/);
  // Through upstream's one settings writer, which applies a change to the settings as they are
  // when it writes. Since v0.1.7 the writer takes the client's patch; an empty one still has the
  // managed policy vet what the change does to the settings.
  NodeAssert.match(
    source.settings,
    /updateSettingsWith: \(apply\) =>\s+updateAndPersistSettings\(\{\}, \(current\) => Effect\.succeed\(apply\(current\)\)\),/,
  );
  NodeAssert.doesNotMatch(source.settings, /lazurio\//);
  NodeAssert.match(source.ws, /\n\s+\.\.\.managedFolderClientConfig\(config\),\n/);
  NodeAssert.match(
    source.contractsServer,
    /lazurioFolder: Schema\.optionalKey\(TrimmedNonEmptyString\),/,
  );
  // The recommended model uses upstream's per-project override and stores its last write in an
  // overlay file, so `packages/contracts/src/settings.ts` carries no model-recommendation fields.
  // The route takes upstream's scope for writing settings.
  NodeAssert.match(
    source.recommendation,
    /projectSettingsOverrides: \{\n\s+\.\.\.current\.projectSettingsOverrides,\n\s+\[projectId\]: \{ \.\.\.overrides, defaultModelSelection: selection \},\n\s+\},/,
  );
  const settingsContract = await read("packages/contracts/src/settings.ts");
  NodeAssert.doesNotMatch(settingsContract, /modelRecommendation|lastManaged|lazurioFolder/);
  NodeAssert.match(
    source.recommendationRoute,
    /authenticateOverlayRoute\(requiredScopeForRpcMethod\(WS_METHODS\.serverUpdateSettings\)\)/,
  );

  // Web: new threads start in the Folder, what leads elsewhere leaves only for a managed
  // Environment, and a managed Environment's /welcome goes to the index behind upstream's route
  // guard.
  NodeAssert.match(
    source.palette,
    /const projectPickerEntries = buildSidebarProjectPickerEntries\(\{\n\s+groups: pickableProjectGroups\(projectGroups\),\n\s+preferredProjectRef: contextualProjectRef,\n\s+\}\)\.filter\(offeredInProjectPicker\(environments\)\);\n/,
  );
  NodeAssert.match(
    source.palette,
    /\n\s+\.filter\(\(environment\) => environment\.serverConfig\?\.lazurioFolder === undefined\)\n/,
  );
  NodeAssert.match(
    source.palette,
    /if \(!everyEnvironmentManaged\(environments\)\) actionItems\.push\(addProjectAction\);/,
  );
  NodeAssert.match(
    source.sidebar,
    /everyEnvironmentIsManaged\n\s+\? lookupProjectScopeItems\.filter\(\(item\) => item\.value !== ADD_PROJECT_SCOPE_ITEM_VALUE\)\n\s+: lookupProjectScopeItems,/,
  );
  NodeAssert.match(
    source.sidebar,
    /\} = useSidebarLookups\(\);\n\s+const delegatedUnderParent = useDelegatedUnderParent\(\);\n\s+const everyEnvironmentIsManaged = useEveryEnvironmentManaged\(\);\n/,
  );
  NodeAssert.match(
    source.sidebar,
    /^import \{ useEveryEnvironmentManaged \} from "\.\.\/lazurio\/managedPromptLinks";\n/m,
  );
  NodeAssert.match(
    source.hero,
    /const projectSelector = managedFolder === undefined \? projectPicker : <span>Lazurio<\/span>;/,
  );
  NodeAssert.match(
    source.firstRun,
    /const \{ decision: nextDecision, persistCompletion \} =\s*useManagedFirstRunDecision\(upstreamDecision\);/,
  );
  NodeAssert.match(
    source.newThread,
    /const environmentServerConfigs = appAtomRegistry\.get\(environmentServerConfigsAtom\);\n(?:\s*\/\/[^\n]*\n)?\s*const managed = managedNewThread\(environmentServerConfigs, projects, projectRef, options\);\n\s*if \(managed === null\) return Promise\.resolve\(null\);\n\s*\(\{ projectRef, options \} = managed\);/,
  );
  NodeAssert.match(
    source.gitActions,
    /if \(\n\s+!gitCwd \|\|\n\s+serverConfig\?\.lazurioFolder === gitCwd \|\|\n\s+serverConfig\?\.lazurioBuddyFolder === gitCwd\n\s+\)\n\s+return null;/,
  );
  before(
    source.welcome,
    "const isWelcomeRoute = useLocation(",
    'if (lazurioFolder !== undefined) return isWelcomeRoute ? <Navigate to="/" replace /> : null;',
    "a managed Environment leaves /welcome behind upstream's welcome-route guard",
  );
  // T3's "Copy prompt link" leaves where "Add project" does (Lazurio/t3code#77): its links open no
  // thread on a managed Environment. Both palette entries and every sent message, a person's or an
  // automation's (TimelineUserMessageRow.tsx), read one value for the whole chat.
  NodeAssert.match(
    source.palette,
    /const promptLinkInput =\n\s+promptLinkTarget === null \|\| everyEnvironmentManaged\(environments\)\n\s+\? null\n/,
  );
  NodeAssert.match(
    source.messageRows,
    /\nimport \{ usePromptLinksOffered \} from "\.\.\/\.\.\/lazurio\/managedPromptLinks";\n/,
  );
  // Both rows build their link only where links are offered, and every button reads that link.
  NodeAssert.match(
    source.messageRows,
    /const promptLink = usePromptLinksOffered\(\) \? promptLinkFor\(text\) : null;/,
  );
  NodeAssert.match(
    source.messageRows,
    /const promptLink = usePromptLinksOffered\(\) \? promptLinkFor\(plainText\) : null;/,
  );
  NodeAssert.equal(source.messageRows.match(/\bpromptLinkFor\(/g)?.length, 2);
  NodeAssert.equal(source.messageRows.match(/label=\{gt`Copy prompt link`\}/g)?.length, 2);
  NodeAssert.equal(
    source.messageRows.match(
      /\{promptLink !== null && \(\n\s+<MessageCopyButton\n\s+text=\{promptLink\}\n\s+label=\{gt`Copy prompt link`\}/g,
    )?.length,
    2,
  );
  // One atom holds the rule for both: the sidebar's "Add project" and the timeline's prompt links.
  NodeAssert.match(
    source.promptLinks,
    /const everyEnvironmentManagedAtom = Atom\.make\(\(get\) =>\n\s+everyEnvironmentManaged\(\n\s+get\(environmentSummaries\.identitiesAtom\),\n\s+get\(environmentServerConfigsAtom\),\n\s+\),\n\)/,
  );
  NodeAssert.match(
    source.promptLinks,
    /export const useEveryEnvironmentManaged = \(\): boolean => useAtomValue\(everyEnvironmentManagedAtom\);\n[^]*export const usePromptLinksOffered = \(\): boolean => !useAtomValue\(everyEnvironmentManagedAtom\);/,
  );
  // Those are all the places the web builds a prompt link to share; a new one is a review.
  const webSources = (await NodeFSP.readdir("apps/web/src", { recursive: true })).filter(
    (file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file),
  );
  const linkBuilders = [];
  for (const file of webSources) {
    if (/\b(promptLinkFor|composerPromptLink)\(/.test(await read(`apps/web/src/${file}`))) {
      linkBuilders.push(file);
    }
  }
  NodeAssert.deepEqual(linkBuilders.toSorted(), [
    "components/CommandPalette.tsx",
    "components/chat/TimelineUserMessageRow.tsx",
    "components/promptLinks/copyPromptLink.ts",
  ]);

  // Every file is the overlay's own or a reviewed allowlist entry.
  for (const file of Object.values(files)) {
    NodeAssert.ok(overlayMayChange(file), file);
  }
});

// Root decision 0201 point 4 (Lazurio/t3code#46): on a Lazurio Environment Codex and Claude sign in
// through their CLIs from the Launchpad. The web offers that page, upstream's auth service refuses
// T3's own Codex sign-in for every client, the Environment runs no ChatGPT handoff, and
// `t3 lazurio providers` turns providers on and reads them again.
NodeTest.test(
  "providers sign in through Lazurio, never through T3's own ChatGPT sign-in",
  async () => {
    const files = {
      runtime: "apps/server/src/orchestration-v2/runtimeLayer.ts",
      ws: "apps/server/src/ws.ts",
      codexSetup: "apps/web/src/components/settings/CodexSetupSection.tsx",
      addProvider: "apps/web/src/components/settings/AddProviderInstanceDialog.tsx",
    };
    const source = Object.fromEntries(
      await Promise.all(Object.entries(files).map(async ([key, file]) => [key, await read(file)])),
    );
    const [overlay, cli, signIn, refresh, signInWeb] = await Promise.all(
      [
        "apps/server/src/lazurio/overlay.ts",
        "apps/server/src/lazurio/cli.ts",
        "apps/server/src/lazurio/providerSignIn.ts",
        "apps/server/src/lazurio/providerRefresh.ts",
        "apps/web/src/lazurio/LazurioSignIn.tsx",
      ].map(read),
    );

    // Server: the one auth service every transport uses is upstream's behind the guard, which
    // runtimeLayer.ts builds once, through the guard.
    NodeAssert.match(
      source.runtime,
      /import \* as LazurioProviderSignIn from "\.\.\/lazurio\/providerSignIn\.ts";/,
    );
    NodeAssert.match(
      source.runtime,
      /const layerProviderAuthServiceProvided = LazurioProviderSignIn\.guard\(\s*ProviderAuthService\.layer,?\s*\)\.pipe\(/,
    );
    NodeAssert.equal(source.runtime.match(/\bProviderAuthService\.layer\b/g)?.length, 1);
    NodeAssert.match(signIn, /if \(config\.lazurioFolder === undefined\) return auth;/);
    NodeAssert.match(
      signIn,
      /start: Effect\.fn\("LazurioProviderSignIn\.start"\)\(\(input, ownerSessionId\) =>/,
    );
    NodeAssert.match(
      signIn,
      /importProfile: Effect\.fn\("LazurioProviderSignIn\.importProfile"\)\(\(input\) =>/,
    );
    NodeAssert.match(
      signIn,
      /reconnectProfile: Effect\.fn\("LazurioProviderSignIn\.reconnectProfile"\)\(\(input\) =>/,
    );
    // Upstream's ChatGPT handoff is a route of its own beside the auth service (Lazurio/t3code#145):
    // ws.ts runs it only through the overlay's refusal, and nothing else reaches it.
    NodeAssert.match(
      source.ws,
      /\[WS_METHODS\.chatGptHandoffSubscribe\]: \(input\) =>\n\s+LazurioProviderSignIn\.handoff\(config, input, \(\) =>\n\s+subscribeChatGptHandoff\(input, currentSessionId\),/,
    );
    NodeAssert.equal(source.ws.match(/\bsubscribeChatGptHandoff\(/g)?.length, 1);
    NodeAssert.match(
      signIn,
      /config\.lazurioFolder === undefined\n\s+\? Stream\.suspend\(upstream\)/,
    );
    // The web starts no handoff through a Lazurio primary, so the target signs in itself.
    NodeAssert.match(
      source.codexSetup,
      /runsChatGptHandoff\(appAtomRegistry\.get\(serverEnvironment\.configValueAtom\(primaryEnvironmentId\)\)\)\n\s+\? primaryEnvironmentId\n\s+: null;/,
    );
    // The route is the overlay's, and the CLI the Launchpad runs reaches it. It takes upstream's
    // scopes for refreshing providers and for changing provider instances (pingdotgg/t3code#9786), so it does only
    // what a client with those scopes could do over the WebSocket.
    NodeAssert.match(
      overlay,
      /ProviderRefreshRoute\.layer\.pipe\(Layer\.provide\(ProviderRefresh\.layer\)\)/,
    );
    NodeAssert.match(
      refresh,
      /export const PROVIDER_REFRESH_SCOPES = \[\n\s+\.\.\.new Set\(\[\n\s+requiredScopeForRpcMethod\(WS_METHODS\.serverRefreshProviders\),\n\s+\.\.\.requiredScopesForServerSettingsPatch\(\{ providerInstances: \{\} \}\),\n\s+\]\),\n\];/,
    );
    NodeAssert.match(
      cli,
      /Command\.withSubcommands\(\[\s*modelCommand,\s*providersCommand,\s*pairingCommand,\s*leaseExtendCommand,\s*capabilitiesCommand,\s*buddyCommand,\s*historyCommand,?\s*\]\)/,
    );
    NodeAssert.match(cli, /providerRefresh: true/);

    // Web: on a Lazurio Environment the page takes the place of T3's sign-in, before any of it.
    const guarded = (text, component, message) => {
      const start = text.indexOf(component);
      NodeAssert.ok(start >= 0, `${message}: component`);
      const body = text.slice(start);
      const guard = body.search(
        /if \(lazurioSignIn\)\s+return (\(\s*)?<LazurioSignIn(Row|Dialog)\b/,
      );
      NodeAssert.ok(guard > 0, `${message}: guard`);
      NodeAssert.ok(guard < body.indexOf("\n  return"), `${message}: before upstream's render`);
    };
    guarded(
      source.codexSetup,
      "export function CodexSetupSection(props: CodexSetupSectionProps) {",
      "the Codex setup in Settings and the welcome",
    );
    // A managed account already signed in keeps upstream's way out (its Disconnect) there.
    NodeAssert.match(
      source.codexSetup,
      /<LazurioSignInRow\s+environmentId=\{props\.environmentId\}\s+instanceId=\{props\.instanceId\}\s+mode=\{props\.mode\}\s+provider=\{props\.provider\}\s+readOnly=\{props\.readOnly\}\s+enabled=\{props\.enabled\}\s+\/>/,
    );
    guarded(
      source.codexSetup,
      "export function AddManagedCodexAccountDialog({",
      "another ChatGPT account",
    );
    // The dialog's "Continue with ChatGPT" is upstream's button inside the overlay's choice, which
    // shows the page in its place on a Lazurio Environment and upstream's button elsewhere. A
    // setupMode lock hides only upstream's button; the choice and its link stay under it.
    NodeAssert.match(
      source.addProvider,
      /<LazurioSignInChoice environmentId=\{environmentId\}>\s*\{driverLocks\?\.configKeys\.has\("setupMode"\) \? null : \(\s*<ChatGptConnectionButton\s+size="sm"\s+onClick=\{\(\) => setAddingChatGptAccount\(true\)\}\s+\/>\s*\)\}\s*<\/LazurioSignInChoice>/,
    );
    NodeAssert.match(
      signInWeb,
      /export function LazurioSignInChoice\(\{[^]*?const signIn = useLazurioSignIn\(environmentId\);[^]*?\n\s+if \(!signIn\) return children;\n\s+return signIn\.toolsUrl \? \(\n\s+<OpenGettingStarted /,
    );

    // Every file is the overlay's own or a reviewed allowlist entry.
    for (const file of Object.values(files)) {
      NodeAssert.ok(overlayMayChange(file), file);
    }
  },
);

NodeTest.test("the Lazurio shell slot survives a rebuild on a new upstream tag", async () => {
  const [page, layout, sidebarUi, chrome, threads] = await Promise.all([
    read("apps/web/index.html"),
    read("apps/web/src/components/AppSidebarLayout.tsx"),
    read("apps/web/src/components/ui/sidebar.tsx"),
    read("apps/web/src/components/sidebar/SidebarChrome.tsx"),
    read("apps/web/src/components/Sidebar.tsx"),
  ]);
  // LazurioPlatform F60, addendum of 2026-11-14: the person moves Buddy off the composer, so the
  // Chat composer keeps upstream's place and never reads the launcher's clearance.
  NodeAssert.doesNotMatch(page, /--lazurio-buddy-clearance|data-chat-composer-stack/);
  // Same-origin loader that Vite leaves alone; the Environment's Launchpad serves it.
  NodeAssert.match(
    page,
    /<script type="module" src="\/\.lazurio\/shell\.js" vite-ignore><\/script>/,
  );
  // Padding, not margin: #root is full width under an overflow-hidden body.
  NodeAssert.match(
    page,
    /#root \{\s*box-sizing: border-box;\s*padding-left: var\(--lazurio-rail-width, 0px\);\s*\}/,
  );
  // T3's sidebar and its toggle are position: fixed, so padding alone leaves them under the
  // rail; with the shell present, the sidebar wrapper becomes their containing block.
  NodeAssert.match(
    page,
    /lazurio-rail:defined ~ #root \[data-slot="sidebar-wrapper"\] \{\s*contain: layout paint;\s*\}/,
  );
  NodeAssert.match(sidebarUi, /data-slot="sidebar-wrapper"/);
  // A narrow window: the conversation takes the whole width without the rail, and the open left
  // panel (T3's modal sheet) carries the rail inside it, so the dialog's focus trap and its
  // aria-hidden on the page outside leave the rail reachable. The breakpoint and the sheet's
  // attributes are T3's own.
  const narrow = page.match(/@media \(max-width: 767px\) \{([\s\S]*?)\n      \}\n/)?.[1] ?? "";
  NodeAssert.match(sidebarUi, /const SIDEBAR_MOBILE_QUERY = "\(max-width: 767px\)";/);
  NodeAssert.match(sidebarUi, /data-mobile="true"\s*data-sidebar="sidebar"/);
  NodeAssert.match(narrow, /#root \{\s*padding-left: 0;\s*\}/);
  NodeAssert.match(
    narrow,
    /body > lazurio-rail:defined:not\(\[data-lazurio-dialog-open\]\) \{\s*display: none;\s*\}/,
  );
  NodeAssert.match(
    narrow,
    /:root:has\(lazurio-rail:defined\) #root \[data-slot="sidebar-wrapper"\] \{\s*contain: layout paint;\s*\}/,
  );
  NodeAssert.match(
    narrow,
    /\[data-mobile="true"\]\[data-sidebar="sidebar"\]:has\(> lazurio-rail:defined\) \{\s*padding-left: var\(--lazurio-rail-width, 0px\);\s*\}/,
  );
  // The right panel (RightPanelSheet.tsx, the one sheet without data-mobile) takes the whole
  // width in a narrow window with the shell present.
  NodeAssert.match(
    narrow,
    /:root:has\(lazurio-rail:defined\) \[data-slot="sheet-popup"\]:not\(\[data-mobile\]\),\n\s+:root:has\(\[data-lazurio-buddy-surface\]\) \[data-slot="sheet-popup"\]:not\(\[data-mobile\]\) \{\s*width: 100vw;\s*min-width: 0;\s*max-width: none;/,
  );
  NodeAssert.ok(
    page.indexOf("@media (max-width: 767px)") > page.search(/#root \{\s*box-sizing: border-box;/),
    "the narrow rule follows the rail's padding, so it wins",
  );
  const mover =
    page.match(/<script>\s*\/\/ The rail in a narrow window[\s\S]*?<\/script>/)?.[0] ?? "";
  NodeAssert.match(
    mover,
    /body\.querySelector\(\s*'\[data-mobile="true"\]\[data-sidebar="sidebar"\]:not\(\[hidden\]\)',?\s*\)/,
  );
  // T3 keeps the closed panel mounted with the hidden attribute (pingdotgg/t3code#23568), so the
  // mover also follows that attribute.
  NodeAssert.match(sidebarUi, /<SheetPopup\s+keepMounted/);
  NodeAssert.match(mover, /attributeFilter: \["aria-hidden", "hidden"\]/);
  NodeAssert.match(mover, /panel\.prepend\(rail\)/);
  NodeAssert.match(mover, /rail\.removeAttribute\("aria-hidden"\)/);
  NodeAssert.match(mover, /body\.insertBefore\(rail, document\.getElementById\("root"\)\)/);
  // A dialog the rail opens (the Environment jump) is drawn only where the rail is: while one is
  // open, the rail is shown wherever it stands (narrowRail.browser.test.tsx).
  NodeAssert.match(
    mover,
    /"data-lazurio-dialog-open",\s*rail\.shadowRoot\?\.querySelector\("dialog\[open\]"\) != null/,
  );
  // The jump focuses its search as it opens: the rail is shown before the shell takes the key.
  NodeAssert.match(
    mover,
    /window\.addEventListener\(\s*"keydown",[\s\S]*?rail\.setAttribute\("data-lazurio-dialog-open", ""\);[\s\S]*?true,\s*\);/,
  );
  NodeAssert.ok(page.indexOf(mover) < page.indexOf("<body>"), "the mover is in the head");
  NodeAssert.match(
    page,
    /<body>\s*<lazurio-rail data-app-sidebar app="chat"><\/lazurio-rail>\s*<div id="root">/,
  );
  NodeAssert.match(
    page,
    /<lazurio-buddy><\/lazurio-buddy>\s*<script type="module" src="\/src\/bootstrap\.ts"><\/script>\s*<\/body>/,
  );
  // The column head sits under the sidebar's top row, with its toggle and the wordmark at the
  // top of the column (the approved design of 2026-10-17). The header renders it and the only
  // sidebar, the thread sidebar, renders the header; the layout and its toggle are upstream's.
  NodeAssert.match(
    chrome,
    /\nexport const SidebarChromeHeader = memo\(function SidebarChromeHeader\(props: \{\n\s*isElectron: boolean;\n\}\) \{\n\s*return \(\n\s*<>\n\s*<SidebarChromeTitlebar \{\.\.\.props\} \/>\n\s*\{createElement\("lazurio-column-head", \{ active: "chat" \}\)\}\n\s*<\/>/,
  );
  NodeAssert.equal(chrome.match(/lazurio-column-head/g)?.length, 1);
  NodeAssert.match(
    chrome,
    /\nconst SidebarChromeTitlebar = memo\(function SidebarChromeTitlebar\(\{/,
  );
  NodeAssert.match(threads, /<SidebarChromeHeader isElectron=\{isElectron\} \/>/);
  NodeAssert.doesNotMatch(layout, /lazurio/i);
  NodeAssert.match(layout, /\n\s*<SidebarControl showSidebar=\{showSidebar\} \/>\n/);
});

NodeTest.test("the Lazurio shell takes T3's sidebar colours through the colour roles", async () => {
  const [page, styles, layout] = await Promise.all([
    read("apps/web/index.html"),
    read("apps/web/src/index.css"),
    read("apps/web/src/components/AppSidebarLayout.tsx"),
  ]);
  // The roles name T3's own tokens, so they follow every theme, light and dark, live. They are
  // declared where T3 recomputes its sidebar palette, so they resolve against the sidebar's values.
  const roles = page.match(/\n\s*:root,\s*\[data-app-sidebar\] \{([^}]*)\}/)?.[1] ?? "";
  const tokens = {
    surface: "var\\(--sidebar\\)",
    ink: "var\\(--contrast-sidebar-foreground\\)",
    "ink-muted": "var\\(--contrast-sidebar-muted-foreground\\)",
    line: "var\\(--contrast-sidebar-border\\)",
    "line-strong":
      "color-mix\\(\\s*in oklab,\\s*var\\(--contrast-sidebar-foreground\\) 24%,\\s*var\\(--sidebar\\)\\s*\\)",
    hover: "var\\(--sidebar-row-hover\\)",
    selected: "var\\(--sidebar-row-selected\\)",
    control: "var\\(--sidebar-control-surface\\)",
    raised: "var\\(--sidebar-row-active\\)",
    overlay: "var\\(--popover\\)",
    "overlay-ink": "var\\(--contrast-popover-foreground\\)",
    focus: "var\\(--ring\\)",
  };
  for (const [role, token] of Object.entries(tokens)) {
    NodeAssert.match(roles, new RegExp(`--lazurio-${role}: ${token};`), role);
  }
  NodeAssert.equal(roles.match(/--lazurio-/g)?.length, Object.keys(tokens).length);
  // The rail joins T3's sidebar palette scope, so it reads as one surface with the sidebar beside
  // it (the default dark sidebar is darker than the document's own --sidebar), grain included.
  NodeAssert.match(page, /<lazurio-rail data-app-sidebar app="chat"><\/lazurio-rail>/);
  NodeAssert.match(
    page,
    /lazurio-rail:defined \{\s*background-image: var\(--surface-grain\);\s*background-repeat: repeat;\s*background-size: var\(--surface-grain-size\);\s*\}/,
  );
  // A rebuild on a new upstream tag keeps every token the roles name, the sidebar palette scope
  // and its contrast recomputation.
  for (const token of [
    "--sidebar",
    "--contrast-sidebar-foreground",
    "--contrast-sidebar-muted-foreground",
    "--contrast-sidebar-border",
    "--sidebar-row-hover",
    "--sidebar-row-selected",
    "--sidebar-control-surface",
    "--sidebar-row-active",
    "--popover",
    "--contrast-popover-foreground",
    "--ring",
    "--surface-grain",
    "--surface-grain-size",
  ]) {
    NodeAssert.match(styles, new RegExp(`\\n\\s*${token}: `), token);
  }
  NodeAssert.match(styles, /\n\[data-app-sidebar\] \{\n\s*--background: /);
  NodeAssert.match(styles, /\n:root,\n\[data-app-sidebar\] \{\n\s*--contrast-/);
  NodeAssert.match(layout, /\n\s*data-app-sidebar=""\n/);
  // With the rail in that scope, a script lookup of [data-app-sidebar] would find the rail first.
  // Upstream uses the attribute only as a CSS scope; a rebuild that starts querying it is a review.
  const sources = (await NodeFSP.readdir("apps/web/src", { recursive: true })).filter((file) =>
    /\.tsx?$/.test(file),
  );
  const users = [];
  for (const file of sources) {
    if ((await read(`apps/web/src/${file}`)).includes("data-app-sidebar")) users.push(file);
  }
  NodeAssert.deepEqual(users, ["components/AppSidebarLayout.tsx"]);
});

// Root decision 0200 (amended 2026-12-06): the web client is named "Lazurio Chat" and replaces T3
// Code's wordmark, logos and splash assets with Lazurio's own symbol and lockup.
NodeTest.test("the app is Lazurio Chat and strips T3 Code's mark", async () => {
  const nameOverlay = [
    "apps/web/index.html",
    "apps/web/public/manifest.webmanifest",
    "apps/web/src/branding.ts",
    "apps/web/src/branding.logic.ts",
    "apps/web/src/lazurio/branding.test.ts",
    "apps/web/src/components/T3Wordmark.tsx",
    "apps/web/src/components/sidebar/SidebarChrome.tsx",
    "apps/web/src/components/ui/standalone-page.tsx",
    "apps/web/vite.config.ts",
  ];
  const [page, manifest, branding, stage, , wordmark, chrome, standalone, viteConfig] =
    await Promise.all(nameOverlay.map(read));
  NodeAssert.match(
    branding,
    /export const APP_BASE_NAME = injectedDesktopAppBranding\?\.baseName \?\? "Lazurio Chat";/,
  );
  NodeAssert.doesNotMatch(branding, /https:\/\/t3\.codes\//);
  NodeAssert.match(branding, /resolveWebAppStageLabel\(\{/);
  NodeAssert.match(stage, /\(input\.development \? "Dev" : "Latest"\)/);
  const logic = await import("../apps/web/src/branding.logic.ts");
  for (const primaryServerVersion of ["0.1.14-lazurio.1", "0.1.14-preview.20261207.1", null]) {
    NodeAssert.equal(
      logic.resolveServerBackedAppDisplayName({
        baseName: "Lazurio Chat",
        fallbackDisplayName: "Lazurio Chat",
        fallbackStageLabel: "Latest",
        primaryServerVersion,
      }),
      "Lazurio Chat",
      String(primaryServerVersion),
    );
  }
  NodeAssert.match(wordmark, /LazurioSymbolMark/);
  NodeAssert.doesNotMatch(wordmark, /M33\.4509/);
  NodeAssert.match(chrome, /<LazurioBrandMark onBackdrop=\{onBackdrop\} \/>/);
  NodeAssert.doesNotMatch(chrome, /T3 Code|T3Wordmark/);
  NodeAssert.match(standalone, /aria-label="Lazurio Chat"/);
  NodeAssert.match(standalone, /<LazurioBrandMark/);
  NodeAssert.doesNotMatch(standalone, /T3 Code|T3Wordmark/);
  NodeAssert.match(page, /<title>Lazurio Chat<\/title>/);
  NodeAssert.match(
    viteConfig,
    /const stageLabel = resolveWebAppStageLabel\(\{\n\s+hostedAppChannel: configuredHostedAppChannel,\n\s+development,\n\s+\}\);\n\s+const title = formatAppDisplayName\(\{ baseName: "Lazurio Chat", stageLabel \}\);/,
  );
  NodeAssert.equal(
    logic.formatAppDisplayName({
      baseName: "Lazurio Chat",
      stageLabel: logic.resolveWebAppStageLabel({ hostedAppChannel: "", development: false }),
    }),
    "Lazurio Chat",
  );
  for (const workflow of [archives, release, ci, dockerfile])
    NodeAssert.doesNotMatch(workflow, /VITE_HOSTED_APP_CHANNEL/);
  NodeAssert.match(page, /<div id="boot-shell-card" aria-label="Lazurio Chat splash screen">/);
  NodeAssert.match(page, /src="\/src\/lazurio\/brand\/symbol-color\.svg"/);
  NodeAssert.doesNotMatch(page, /T3 Code/);
  const webManifest = JSON.parse(manifest);
  NodeAssert.equal(webManifest.name, "Lazurio Chat");
  NodeAssert.equal(webManifest.short_name, "Lazurio Chat");
  // Upstream binary asset folders stay unmodified in Git; built archives/images overlay Lazurio icons.
  const upstreamSha = /UPSTREAM_SHA: ([0-9a-f]{40})/.exec(ci)?.[1];
  NodeAssert.ok(upstreamSha);
  NodeAssert.doesNotThrow(() =>
    NodeChildProcess.execFileSync("git", [
      "diff",
      "--quiet",
      upstreamSha,
      "--",
      "apps/web/public",
      "assets",
      ":(exclude)apps/web/public/manifest.webmanifest",
      ":(exclude)apps/web/public/assets/avatar.webp",
    ]),
  );
  for (const file of nameOverlay) {
    NodeAssert.ok(overlayMayChange(file), file);
  }
});

// A stylesheet's top-level rules, each with its selector and the declarations directly in it;
// comments and nested blocks (index.css's @variant, @layer and the like) are left out. Enough
// for index.css and the overlay's theme.css, not a general CSS parser.
function topLevelRules(css) {
  const text = css.replace(/\/\*[^]*?\*\//g, "");
  const rules = [];
  let depth = 0;
  let start = 0;
  let own = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "{") {
      if (depth === 0) {
        // After any statement at-rule (@import, @custom-variant) that ends in a semicolon.
        const prelude = text.slice(start, index);
        const selector = prelude.slice(prelude.lastIndexOf(";") + 1);
        rules.push({ selector: selector.trim().replace(/\s+/g, " ") });
        own = "";
      } else if (depth === 1) {
        // The nested block's own prelude is not a declaration of this rule.
        own = own.slice(0, Math.max(own.lastIndexOf(";"), own.lastIndexOf("}")) + 1);
      }
      depth += 1;
      start = index + 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        const rule = rules.at(-1);
        rule.declarations = own
          .split(";")
          .map((declaration) => declaration.trim())
          .filter((declaration) => declaration.length > 0)
          .map((declaration) => {
            const colon = declaration.indexOf(":");
            return [declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim()];
          });
      }
      if (depth === 1) own += ";";
      start = index + 1;
    } else if (depth === 1) {
      own += character;
    }
  }
  return rules;
}

// Root decision 0200, point 4: T3's standard look takes the design system's tokens (--lz-*), which
// the shell declares on the root (data-lazurio-theme="light"), through one overlay stylesheet, only
// where no theme is picked: in light mode, and in dark mode where the shell marks a dark variant (root
// decision 0208). T3's --contrast-* tokens follow; without the shell nothing matches.
NodeTest.test("the design system's light look maps the shell's tokens onto T3's own", async () => {
  const [main, theme, styles] = await Promise.all(
    ["apps/web/src/main.tsx", "apps/web/src/lazurio/theme.css", "apps/web/src/index.css"].map(read),
  );
  // One import, right after T3's own stylesheet.
  NodeAssert.match(main, /\nimport "\.\/index\.css";\nimport "\.\/lazurio\/theme\.css";\n/);
  NodeAssert.equal(main.match(/theme\.css/g)?.length, 1);
  NodeAssert.ok(overlayMayChange("apps/web/src/main.tsx"));
  // Two mappings, both behind the shell's mark and its value, outside a picked theme, and outside
  // dark mode unless the Environment's theme has a dark variant: the document's root and the
  // sidebar's palette scope, which the shell's rail joins. Then the rail's own rule (below).
  const gate =
    ':root[data-lazurio-theme="light"]:not([data-theme-id]):is(:not(.dark), [data-lazurio-theme-dark])';
  const [rootRule, sidebarRule, railRule, ...extra] = topLevelRules(theme);
  NodeAssert.deepEqual(
    [rootRule, sidebarRule, railRule].map((rule) => rule?.selector),
    [gate, `${gate} [data-app-sidebar]`, "lazurio-rail[data-app-sidebar]"],
  );
  NodeAssert.equal(extra.length, 0);
  const rules = [rootRule, sidebarRule];
  // The tokens T3 declares in those scopes in index.css: its root (and the font tokens of its
  // @theme, which Tailwind emits on the root), and its sidebar palette scope.
  const declared = (selectors) =>
    new Set(
      topLevelRules(styles)
        .filter((rule) => selectors.includes(rule.selector))
        .flatMap((rule) => rule.declarations.map(([name]) => name)),
    );
  const scopes = [declared([":root", "@theme"]), declared(["[data-app-sidebar]"])];
  // The design system's tokens the mapping reads, each a name the shell's interface v1 promises
  // (LazurioPlatform src/shell/interface.ts `declares`, kept by tests/shell-tokens.test.ts). The
  // values are the design system's and arrive with the Platform; a new name needs the promise.
  const promised = [
    "--lz-accent",
    "--lz-accent-button",
    "--lz-accent-button-hover",
    "--lz-danger",
    "--lz-danger-bg",
    "--lz-font-mono",
    "--lz-font-sans",
    "--lz-gray-100",
    "--lz-gray-50",
    "--lz-green-500",
    "--lz-info",
    "--lz-ink",
    "--lz-ink-muted",
    "--lz-line",
    "--lz-on-accent",
    "--lz-paper",
    "--lz-radius-sm",
    "--lz-red-500",
    "--lz-success",
    "--lz-surface",
    "--lz-warning",
    "--lz-warning-bg",
  ];
  const used = new Set();
  for (const [index, rule] of rules.entries()) {
    const values = new Map(rule.declarations);
    NodeAssert.equal(
      values.size,
      rule.declarations.length,
      `${rule.selector}: one value per token`,
    );
    for (const [name, value] of rule.declarations) {
      // T3's raw tokens only, never what T3 derives from them, a picked theme's roles, the shell's
      // colour roles or the design system's own tokens.
      NodeAssert.match(name, /^--[a-z][a-z0-9-]*$/, name);
      NodeAssert.doesNotMatch(name, /^--(contrast|app-theme|lazurio|lz)-/, name);
      NodeAssert.ok(scopes[index].has(name), `${name} is not declared in index.css's same scope`);
      // No colour literal: a promised design system token, or no grain at all.
      if (name === "--surface-grain") {
        NodeAssert.equal(value, "none");
        continue;
      }
      const token = /^var\((--lz-[a-z0-9-]+)\)$/.exec(value)?.[1];
      NodeAssert.ok(token && promised.includes(token), `${name}: ${value}`);
      used.add(token);
    }
    // The shell's switch: its active tab (row-active) never melts into its track.
    NodeAssert.ok(values.has("--sidebar-row-active") && values.has("--sidebar-control-surface"));
    NodeAssert.notEqual(
      values.get("--sidebar-row-active"),
      values.get("--sidebar-control-surface"),
    );
  }
  NodeAssert.deepEqual([...used].toSorted(), promised.toSorted());
  // The rail inherits from the document every colour an Environment theme sets (LazurioPlatform
  // shellThemeColors), and nothing else: the shell's own design-system tokens on :host would otherwise
  // make the rail Lazurio's paper beside a themed sidebar (Ring 0, 2026-10-19).
  const themeColors = [
    "--lz-surface",
    "--lz-paper",
    "--lz-ink",
    "--lz-ink-muted",
    "--lz-line",
    "--lz-accent",
    "--lz-accent-button",
    "--lz-accent-button-hover",
    "--lz-on-accent",
    "--lz-gray-50",
    "--lz-gray-100",
    "--lz-red-500",
    "--lz-danger",
    "--lz-danger-bg",
    "--lz-warning",
    "--lz-warning-bg",
    "--lz-green-500",
    "--lz-success",
    "--lz-info",
    "--lz-info-bg",
  ];
  NodeAssert.deepEqual(
    railRule.declarations,
    themeColors.map((name) => [name, "inherit"]),
  );
  // Every colour the sidebar's scope reads is one of them; type and corners are not a theme's.
  for (const [name, value] of sidebarRule.declarations) {
    const token = /^var\((--lz-[a-z0-9-]+)\)$/.exec(value)?.[1];
    if (token === undefined || /^--lz-(font|radius)-/.test(token)) continue;
    NodeAssert.ok(themeColors.includes(token), `${name}: ${token} is not a theme colour`);
  }
  NodeAssert.doesNotMatch(
    theme.replace(/\/\*[^]*?\*\//g, ""),
    /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(|!important/i,
  );
  // Type, corners and texture: the design system's faces (the shell declares them), its control
  // radius, and no grain.
  const root = new Map(rules[0].declarations);
  NodeAssert.equal(root.get("--font-sans"), "var(--lz-font-sans)");
  NodeAssert.equal(root.get("--font-mono"), "var(--lz-font-mono)");
  NodeAssert.equal(root.get("--control-radius"), "var(--lz-radius-sm)");
  NodeAssert.equal(root.get("--surface-grain"), "none");
  // A picked theme maps T3's roles on the same root, behind data-theme-id, which the gate leaves out.
  NodeAssert.match(styles, /\nhtml\[data-theme-id\]:not\(\[data-theme-id=""\]\) \{\n/);
  NodeAssert.match(styles, /\nhtml\[data-theme-id\] \[data-app-sidebar\] \{\n/);
});

// The Environment's theme is right from the first paint (root decision 0208, LazurioPlatform F36's
// addendum of 2026-10-18): `/.lazurio/shell.js` declares the tokens and the theme its origin
// remembers as it evaluates, so it runs before T3's own module. Both are module scripts, which run
// in document order, and Vite's build keeps the shell's tag before the entry it emits.
NodeTest.test("the Environment's shell runs before T3's own module", async () => {
  const html = await read("apps/web/index.html");
  const shell = html.indexOf(
    '<script type="module" src="/.lazurio/shell.js" vite-ignore></script>',
  );
  const entry = html.indexOf('<script type="module" src="/src/bootstrap.ts"></script>');
  NodeAssert.ok(shell >= 0, "the shell's script tag");
  NodeAssert.ok(entry >= 0, "T3's entry module");
  NodeAssert.ok(shell < entry);
});

// Root decision 0191 (plan DEV-6646): each thread's agents drive a window of their own in the
// Environment browser through AGENT_BROWSER_SESSION, set by the overlay's agent-scope decorator,
// through each Codex thread's config (one app-server serves every thread), and in the environment of
// the thread's terminal shells (Lazurio/t3code#73).
NodeTest.test(
  "every provider process and terminal of a thread gets the thread's agent-browser session",
  async () => {
    const [server, codex, terminals, session] = await Promise.all([
      read("apps/server/src/server.ts"),
      read("apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts"),
      read("apps/server/src/terminal/Manager.ts"),
      import("../apps/server/src/lazurio/agentBrowserSession.ts"),
    ]);
    NodeAssert.equal(session.AGENT_BROWSER_SESSION_ENV, "AGENT_BROWSER_SESSION");
    // The server's one agent scope, below every agent and terminal spawn, is upstream's behind the
    // decorator, and only through it.
    NodeAssert.match(
      server,
      /\n\s+Layer\.provideMerge\(LazurioAgentBrowserSession\.decorateAgentScope\(AgentScopeLive\.layer\)\),\n/,
    );
    NodeAssert.equal(server.match(/decorateAgentScope\(/g)?.length, 1);
    NodeAssert.equal(server.match(/AgentScopeLive\.layer/g)?.length, 1);
    // A Codex thread's start, resume and fork take its runtime params, whose config sets the
    // session through Codex's shell environment policy.
    const start = codex.indexOf("function codexThreadRuntimeParams(");
    NodeAssert.ok(start >= 0, "CodexAdapterV2.ts must build a thread's runtime params");
    const params = codex.slice(start, codex.indexOf("\n}\n", start));
    NodeAssert.match(
      params,
      /\n\s+\.\.\.LazurioAgentBrowserSession\.codexThreadConfig\(mcpSession\),\n/,
    );
    NodeAssert.equal(codex.match(/LazurioAgentBrowserSession\.codexThreadConfig\(/g)?.length, 1);
    NodeAssert.deepEqual(session.codexThreadConfig({ threadId: "thread-1" }), {
      "shell_environment_policy.set.AGENT_BROWSER_SESSION": "t3-thread-1",
    });
    NodeAssert.deepEqual(session.codexThreadConfig(undefined), {});
    // A thread's terminal: one call, right where the terminal manager builds the environment of
    // the thread's shell and before any shell starts with it. The agent scope still gets no thread
    // for a terminal, so upstream's per-thread bookkeeping stays its agents'.
    NodeAssert.match(
      terminals,
      /\n\s+const terminalEnv = createTerminalSpawnEnv\([^)]*\);\n(?:\s*\/\/[^\n]*\n)?\s+LazurioAgentBrowserSession\.setTerminalSession\(terminalEnv, session\.threadId, platform\);\n/,
    );
    NodeAssert.equal(terminals.match(/LazurioAgentBrowserSession\./g)?.length, 1);
    NodeAssert.ok(
      terminals.indexOf("LazurioAgentBrowserSession.setTerminalSession(") <
        terminals.indexOf("yield* trySpawn(shellCandidates, terminalEnv, session);"),
    );
    NodeAssert.equal(terminals.match(/agentScope\s*\.wrap\(/g)?.length, 1);
    const terminalScope = /agentScope\s*\.wrap\(\{([^}]*)\}\)/.exec(terminals)?.[1] ?? "";
    NodeAssert.match(terminalScope, /\bname: "terminal",/);
    NodeAssert.doesNotMatch(terminalScope, /threadId/);
    const terminalEnv = { PATH: "/usr/bin" };
    session.setTerminalSession(terminalEnv, "thread-1", "linux");
    NodeAssert.deepEqual(terminalEnv, { PATH: "/usr/bin", AGENT_BROWSER_SESSION: "t3-thread-1" });
    const windowsTerminalEnv = { PATH: "C:\\Windows" };
    session.setTerminalSession(windowsTerminalEnv, "thread-1", "win32");
    NodeAssert.deepEqual(windowsTerminalEnv, { PATH: "C:\\Windows" });
    NodeAssert.ok(overlayMayChange("apps/server/src/terminal/Manager.ts"));
  },
);

// The web client has no browser: on a Lazurio Environment the right panel shows the thread's tabs
// of the Environment browser, each the view of one remote tab in a frame, from the list T3 Code's
// server keeps in the thread's holder file (LazurioPlatform F47, task 501).
NodeTest.test(
  "the right panel shows the thread's Environment browser tabs through its seams",
  async () => {
    const [store, tabs, chatView, view, component, threadTabs, entities, chatRightPanel] =
      await Promise.all(
        [
          "apps/web/src/rightPanelStore.ts",
          "apps/web/src/components/RightPanelTabs.tsx",
          "apps/web/src/components/ChatView.tsx",
          "apps/web/src/lazurio/environmentBrowser.ts",
          "apps/web/src/lazurio/LazurioEnvironmentBrowser.tsx",
          "apps/web/src/lazurio/threadTabs.ts",
          "apps/web/src/state/entities.ts",
          "apps/web/src/components/chat/ChatRightPanel.tsx",
        ].map(read),
      );
    // A surface kind of its own: preview reconciliation drops preview tabs without a server tab.
    // One member: this Environment's tab by its id only, another Environment's with its view.
    NodeAssert.match(
      store,
      /\| \{ id: `environment-browser:\$\{string\}`; kind: "environment-browser"; view\?: string \};/,
    );
    NodeAssert.equal(store.match(/kind: "environment-browser"/g)?.length, 1);
    // The overlay's kind opens Nová karta, the same id the overlay's new tabs have.
    NodeAssert.match(
      store,
      /case "environment-browser":\n(?:\s*\/\/[^\n]*\n)?\s+return \{ id: `environment-browser:new-tab:\$\{randomUUID\(\)\}`, kind \};/,
    );
    NodeAssert.match(threadTabs, /const NEW_TAB_PREFIX = "environment-browser:new-tab:";/);
    // One generic store action, through upstream's own automatic or user updates; no other overlay
    // action, and no import of the overlay in the store.
    NodeAssert.match(
      store,
      /lazurio: \(ref, automatic, update\) =>\n\s+set\(\(state\) =>\s+\(automatic \? automaticUpdate : userAction\)\(state, scopedThreadKey\(ref\), update\),?\s+\),/,
    );
    NodeAssert.doesNotMatch(store, /openEnvironmentBrowser|settleEnvironmentBrowser|\.\/lazurio\//);
    // Upstream's reopening of closed views (Mod+Shift+T) leaves these tabs out: closing one lets
    // go of it, and Vrátit is its way back.
    NodeAssert.match(
      store,
      /\(surface\.kind === "preview" && surface\.resourceId !== null\) \|\|\n(?:\s*\/\/[^\n]*\n)?\s+surface\.kind === "environment-browser"\n\s+\)\n\s+continue;\n\s+useClosedViewStore\.getState\(\)\.remember\(/,
    );
    // The strip's title, icon and tooltip come from the overlay, its hook is one call.
    NodeAssert.match(tabs, /^import \* as Lazurio from "~\/lazurio\/LazurioEnvironmentBrowser";$/m);
    // The frames' titles reach the compiled strip as an input, never read from a store in render.
    NodeAssert.match(
      tabs,
      /case "environment-browser":\n\s+return Lazurio\.surfaceTitle\(surface, lazurioTitles \?\? \{\}\);/,
    );
    NodeAssert.match(tabs, /\n\s+lazurioTitles\?: Lazurio\.FrameTitles,\n\): string \{/);
    NodeAssert.match(
      tabs,
      /title=\{surfaceTitle\(\n\s+surface,\n\s+props\.previewSessions,\n\s+props\.terminalLabelsById,\n\s+messages,\n\s+lazurio\.titles,\n\s+\)\}/,
    );
    NodeAssert.match(
      tabs,
      /case "environment-browser":\n\s+return <Lazurio\.SurfaceIcon surface=\{surface\} \/>;/,
    );
    NodeAssert.match(
      tabs,
      /\n {2}const lazurio = Lazurio\.useRightPanel\(\n\s+addSurfaceActions\.map\(/,
    );
    // A draft offers Nová karta as a thread does (Lazurio/t3code#53): upstream's empty panel
    // carries no line of the overlay's.
    NodeAssert.doesNotMatch(tabs, /browserNote/);
    // Each strip tab is upstream's compiled RightPanelTab: the overlay's tooltip is a component in
    // place of the title, so the tab's props stay upstream's.
    NodeAssert.match(
      tabs,
      /\) : \(\n\s+<Lazurio\.TabTooltip surface=\{surface\} title=\{title\} \/>\n\s+\)\n\s+\}\n\s+\/>/,
    );
    NodeAssert.doesNotMatch(tabs, /environmentBrowserTitles|previewBridge \? browserDefaults/);
    // ChatView: one hook call, and upstream's surface in view wrapped once beside the frames.
    NodeAssert.equal(chatView.match(/useLazurioThreadTabs\(/g)?.length, 1);
    // A draft opens no stream until its first message makes it a thread, which then holds the
    // draft's tabs (Lazurio/t3code#53), and a side chat renders ChatView embedded without a panel.
    NodeAssert.match(
      chatView,
      /useLazurioThreadTabs\(embedded \? null : activeThreadRef, \{\n\s+inlinePanel: buddyPanelOpensItself\(!shouldUsePlanSidebarSheet, buddyFramed\),\n\s+draft: !isServerThread,\n\s+\}\);/,
    );
    NodeAssert.match(chatView, /const rightPanelActiveContent = activeThreadRef \? \(/);
    NodeAssert.match(
      chatView,
      /const rightPanelContent = activeThreadRef \? \(\n\s+<LazurioRightPanelSurfaces\n\s+threadRef=\{activeThreadRef\}\n\s+surfaces=\{renderedRightPanelSurfaces\}\n\s+activeSurfaceId=\{renderedRightPanelSurface\?\.id \?\? null\}\n\s+>\n\s+\{rightPanelActiveContent\}/,
    );
    // Since pingdotgg/t3code#22700 ChatView hands the panel's content once, as children, to ChatRightPanel, which
    // passes its props to RightPanelTabs inline and in the sheet alike.
    NodeAssert.equal(chatView.match(/\{rightPanelContent\}/g)?.length, 1);
    NodeAssert.match(
      chatView,
      /<ChatRightPanel\n[^]*?\n\s+\{rightPanelContent\}\n\s+<\/ChatRightPanel>/,
    );
    NodeAssert.equal(chatRightPanel.match(/<RightPanelTabs\s+\{\.\.\.tabs\}/g)?.length, 2);
    NodeAssert.doesNotMatch(chatView, /environmentBrowser\.|kind === "environment-browser"/);
    // Upstream's own Browser is there only in the desktop app or where the Environment's server
    // advertises its server browser, which a Lazurio Environment's does not (the server's seams
    // below), so the web needs no seam of its own to leave it out.
    NodeAssert.equal(
      chatView.match(
        /const activeEnvironmentServerBrowser = useEnvironmentSupportsServerBrowser\(/g,
      )?.length,
      1,
    );
    NodeAssert.equal(
      chatView.match(
        /const browserAvailable = isPreviewSupportedInRuntime\(\) \|\| activeEnvironmentServerBrowser;/g,
      )?.length,
      1,
    );
    NodeAssert.equal(
      chatView.match(/browserAvailable=\{canOperatePreview && browserAvailable\}/g)?.length,
      1,
    );
    NodeAssert.equal(entities.match(/capabilities\s*\.serverBrowser === true/g)?.length, 2);
    // Mounted while the panel shows the thread, one per thread and tab; a hidden one keeps its size
    // (visibility, never display: the view sizes its remote window to its page area, F39 point 3).
    NodeAssert.match(component, /if \(isPreviewSupportedInRuntime\(\)\) return props\.children;/);
    NodeAssert.match(component, /props\.surfaces\.filter\(isEnvironmentBrowserSurface\)\.map\(/);
    NodeAssert.match(component, /key=\{`\$\{threadKey\}:\$\{surface\.id\}`\}/);
    NodeAssert.match(component, /!shown && "invisible"/);
    NodeAssert.match(component, /inert=\{!shown\}/);
    NodeAssert.doesNotMatch(component, /"hidden"|\bhidden=|display: ?"?none/);
    NodeAssert.match(
      component,
      /threadRef\.environmentId === primaryEnvironmentId &&\n\s+!isPreviewSupportedInRuntime\(\)/,
    );
    // The list comes from this page's own server, the holds go there too, never elsewhere.
    NodeAssert.match(threadTabs, /export const THREAD_TABS_ROUTE = "\/api\/lazurio\/thread-tabs";/);
    NodeAssert.match(
      component,
      /new EventSource\(\n\s+`\$\{THREAD_TABS_ROUTE\}\/events\?threadId=\$\{encodeURIComponent\(threadRef\.threadId\)\}`,/,
    );
    NodeAssert.match(threadTabs, /window\.fetch\(`\$\{THREAD_TABS_ROUTE\}\/\$\{action\}`, \{/);
    NodeAssert.match(threadTabs, /credentials: "same-origin"/);
    NodeAssert.match(threadTabs, /redirect: "error"/);
    // A frame of this Environment's tab is the server's view origin and the tab's id; no address of
    // it is stored, and a framed view is never on this page's origin.
    NodeAssert.match(component, /`\$\{snapshot\.viewOrigin\}\/t\/\$\{tabId\}`/);
    NodeAssert.match(threadTabs, /!viewOrigin\.startsWith\("https:\/\/"\)/);
    NodeAssert.match(view, /if \(url\.origin === pageOrigin\) return null;/);
    for (const source of [view, component, threadTabs]) {
      NodeAssert.doesNotMatch(source, /localStorage|sessionStorage|persist\(|ClientSettings/);
    }
    // The frame, and the way out of it when the gateway's sign-in cannot render in a frame.
    NodeAssert.match(component, /allow="clipboard-read; clipboard-write; fullscreen"/);
    NodeAssert.match(
      component,
      /sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals"/,
    );
    NodeAssert.match(component, /<a href=\{view\} target="_blank" rel="noopener" \/>/);
    // Only the panel's own frame, on its view's origin, is heard (unit tests in src/lazurio).
    NodeAssert.match(
      component,
      /readEnvironmentBrowserMessage\(\n\s+event,\n\s+frame\.current\?\.contentWindow \?\? null,/,
    );
    NodeAssert.match(view, /if \(frame === null \|\| event\.source !== frame\) return null;/);
    NodeAssert.match(view, /if \(origin === null \|\| event\.origin !== origin\) return null;/);
    NodeAssert.match(view, /message\.type === "lazurio-browser:closed"/);
    for (const file of environmentBrowserOverlay) {
      NodeAssert.ok(overlayMayChange(file), file);
    }
  },
);

// Plan DEV-6646, task 501: the panel opens by itself only on the server's reveal of a tab an agent
// opened, and a plain click on a chat link to one remote tab opens that tab there. The seams are
// ChatView's one hook call, openProactive's surface type and the timeline's data-timeline-root.
NodeTest.test("the panel opens on an agent's tab through its seams", async () => {
  const [store, timeline, component, threadTabs, host, tabsService] = await Promise.all(
    [
      "apps/web/src/rightPanelStore.ts",
      "apps/web/src/components/chat/MessagesTimeline.tsx",
      "apps/web/src/lazurio/LazurioEnvironmentBrowser.tsx",
      "apps/web/src/lazurio/threadTabs.ts",
      "apps/server/src/lazurio/environmentBrowser.ts",
      "apps/server/src/lazurio/threadTabs.ts",
    ].map(read),
  );
  // The app opens it, not the person: an automatic update, refused once the person chose.
  NodeAssert.match(
    store,
    /openProactive: \([^]*?\{ kind: "pull-request" \| "pull-requests" \| "environment-browser" \}/,
  );
  // The strip already has the tab when it is revealed, so both reveals ask upstream to activate an
  // existing surface (pingdotgg/t3code#13608); without it preview_open would never open the panel.
  NodeAssert.match(
    threadTabs,
    /\.openProactive\(\n\s+threadRef,\n\s+\{ id: tabSurfaceId\(tabId\), kind: "environment-browser" \},\n\s+revision,\n\s+true,\n\s+\);/,
  );
  NodeAssert.match(
    threadTabs,
    /store\.openProactive\(threadRef, surface, store\.getUserActionRevision\(threadRef\), true\);/,
  );
  NodeAssert.match(threadTabs, /if \(!sync\.inlinePanel\) return;/);
  // Links in the chat's timeline rows, before the chat's own handlers, on a plain click only.
  NodeAssert.match(timeline, /data-timeline-root="true"/);
  NodeAssert.match(component, /const CHAT_ROW = "\[data-timeline-root\]";/);
  NodeAssert.match(component, /document\.addEventListener\("click", openInPanel, true\);/);
  NodeAssert.match(component, /if \(!isPlainPrimaryClick\(event\)/);
  NodeAssert.match(
    threadTabs,
    /environmentBrowserLink\(href, window\.location\.origin, snapshot\.viewOrigin\)/,
  );
  // The host records every tab preview_open opens or adopts in the thread's strip, revealed unless
  // it asked for background work; the service records a new binding of the thread's session too,
  // unless another strip holds that tab or another session's binding names it (LazurioPlatform#974).
  NodeAssert.match(
    host,
    /const reveals = \(input: PreviewAutomationOpenInput\) => \(input\.open \?\? input\.show\) !== false;/,
  );
  NodeAssert.match(host, /yield\* adopt\(request\.threadId, targetId, reveals\(input\)\);/);
  NodeAssert.match(host, /Effect\.andThen\(threadTabs\.record\(threadId, targetId, revealed\)\)/);
  NodeAssert.match(tabsService, /if \(anothersTab\(stripOf\(threadId\), binding\)\) \{/);
  NodeAssert.match(tabsService, /await record\(threadId, binding\.targetId, true\);/);
  // Nor while the Platform has not verified the session's binding (C19, LazurioPlatform#989):
  // marks listed before and after the read, and a second read that must agree.
  NodeAssert.match(tabsService, /const markedBefore = await unverifiedSessions\(\);/);
  NodeAssert.match(tabsService, /const markedAfter = await unverifiedSessions\(\);/);
  NodeAssert.match(
    tabsService,
    /if \(marked\(binding\.session\) \|\| readAgain\?\.get\(binding\.session\) !== binding\.targetId\) continue;/,
  );
});

// A plain click on a thread's server in upstream's Servers panel (pingdotgg/t3code#22542) opens it in
// a new tab of the Environment browser; without the thread's strip only an available preview opens
// it, else a notice says why, and a modified or middle click stays upstream's (browser test in
// src/lazurio/threadServersPanel.browser.test.tsx).
NodeTest.test(
  "a thread's server opens in the Environment browser through the panel's seam",
  async () => {
    const [panel, threadTabs] = await Promise.all(
      [
        "apps/web/src/components/chat/ThreadServersPanel.tsx",
        "apps/web/src/lazurio/threadTabs.ts",
      ].map(read),
    );
    NodeAssert.match(panel, /import \{ openPageInPanel \} from "\.\.\/\.\.\/lazurio\/threadTabs";/);
    NodeAssert.match(
      panel,
      /\n\s+return;\n\s+\}\n\s+\/\/ Lazurio overlay: [^\n]*\n\s+if \(await openPageInPanel\(threadRef, server\.url\)\) return;\n\s+const result = await openDiscoveredPort\(/,
    );
    NodeAssert.equal(panel.match(/openPageInPanel/g)?.length, 2);
    NodeAssert.match(
      threadTabs,
      /if \(snapshot === undefined \|\| snapshot === null\) \{\n\s+if \(isPreviewAvailableFor\(threadRef\.environmentId\)\) return false;\n/,
    );
  },
);

// Task 501: a thread's tabs live in its holder file, which the view's hub reads, and the web reaches
// them through an overlay route with its own prefix, authenticated like T3 Code's routes, with
// upstream's preview scopes, its event stream never compressed or buffered.
NodeTest.test("a thread's tabs live in its holder file behind an overlay route", async () => {
  const [route, service, holders, overlay, routeAuth, lifecycle, vectors] = await Promise.all(
    [
      "apps/server/src/lazurio/threadTabsRoute.ts",
      "apps/server/src/lazurio/threadTabs.ts",
      "apps/server/src/lazurio/holders.ts",
      "apps/server/src/lazurio/overlay.ts",
      "apps/server/src/lazurio/routeAuth.ts",
      "apps/server/src/lazurio/threadLifecycle.ts",
      "apps/server/src/lazurio/holders.vectors.test.ts",
    ].map(read),
  );
  NodeAssert.match(route, /export const THREAD_TABS_ROUTE = "\/api\/lazurio\/thread-tabs";/);
  // The overlay's routes authenticate as upstream's HTTP routes do, through one helper.
  NodeAssert.match(
    route,
    /import \{ authenticateOverlayRoute as authenticate \} from "\.\/routeAuth\.ts";/,
  );
  NodeAssert.match(routeAuth, /serverAuth\.authenticateHttpRequest\(request\)/);
  NodeAssert.match(routeAuth, /if \(!session\.scopes\.includes\(scope\)\)/);
  for (const source of [route, routeAuth]) {
    NodeAssert.doesNotMatch(source, /authenticateWebSocketUpgrade|authenticateMediaRequest/);
  }
  NodeAssert.match(route, /read: requiredScopeForRpcMethod\(WS_METHODS\.previewList\),/);
  NodeAssert.match(route, /hold: requiredScopeForRpcMethod\(WS_METHODS\.previewOpen\),/);
  NodeAssert.match(route, /release: requiredScopeForRpcMethod\(WS_METHODS\.previewClose\),/);
  // A person's page opens with the scope of upstream's preview open, as a tab preview_open opens.
  NodeAssert.match(
    route,
    /`\$\{THREAD_TABS_ROUTE\}\/open`,\n\s+Effect\.gen\(function\* \(\) \{\n\s+yield\* authenticate\(threadTabsScopes\.hold\);/,
  );
  NodeAssert.match(
    route,
    /headers: \{ "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" \}/,
  );
  // The holder file is the Platform's contract, copied with its release named, and that release's
  // vectors run against the copy; a holder file names its schema and the contract that wrote it.
  NodeAssert.match(
    holders,
    /`src\/browser\/contract\/pure\.ts` and `node\.ts` at\s+\* release v0\.1\.22/,
  );
  NodeAssert.match(holders, /export const holderContract = "0\.1\.22";/);
  NodeAssert.match(
    vectors,
    /taken from its\n\/\/ release v0\.1\.22 \(src\/browser\/contract\/vectors\/v1\//,
  );
  NodeAssert.match(service, /holderFileText\([\s\S]*?holderContract,?\s*\)/);
  NodeAssert.match(service, /export const MAX_THREAD_TABS = 128;/);
  NodeAssert.match(service, /holderFileText\(/);
  // T3 Code never closes a tab of the browser: the service has no browser connection at all.
  NodeAssert.doesNotMatch(
    service,
    /connectEnvironmentBrowser|Target\.closeTarget|agent-browser.*close/,
  );
  // The overlay's one layer: the overlay's routes, the thread tabs route over the Environment
  // browser host, whose pages it opens, all over one thread tabs service, which follows the
  // threads' lifecycle. /mcp's preview list and close get the same host and strips, by layer
  // memoization (Lazurio/t3code#200).
  NodeAssert.match(
    overlay,
    /\nconst threadTabs = ThreadTabs\.layer\.pipe\(Layer\.provide\(ThreadLifecycle\.layer\)\);\n(?:\/\/[^\n]*\n)*const environmentBrowser = EnvironmentBrowser\.layer\.pipe\(Layer\.provide\(threadTabs\)\);\n/,
  );
  NodeAssert.match(
    overlay,
    /\nexport const layer = Layer\.mergeAll\(\s*ThreadTabsRoute\.layer\.pipe\(Layer\.provide\(environmentBrowser\)\),\s*ModelRecommendationRoute\.layer,\s*ProviderRefreshRoute\.layer\.pipe\(Layer\.provide\(ProviderRefresh\.layer\)\),\s*BuddySurfaceThreadRoute\.layer,\s*BuddySignal\.layer\.pipe\(\s*Layer\.provide\(BuddyTaskFailures\.layer\),\s*Layer\.provide\(controlPlane\),?\s*\),\s*AgentCliSendState\.layer,\s*ControlPlaneRoute\.layer\.pipe\(Layer\.provide\(controlPlane\), Layer\.provide\(ThreadLifecycle\.layer\)\),\s*Layer\.mergeAll\(BuddySurfaceDays\.layer, ActingSendersRoute\.layer\)\.pipe\(\s*Layer\.provide\(ActingSenders\.layer\),?\s*\),?\s*\)\.pipe\(Layer\.provide\(threadTabs\)\);/,
  );
  NodeAssert.match(
    overlay,
    /export const withEnvironmentBrowserTabs = <A, E, R>\(mcp: Layer\.Layer<A, E, R>\) =>\n\s+mcp\.pipe\(Layer\.provide\(environmentBrowser\)\);/,
  );
  NodeAssert.equal(overlay.match(/EnvironmentBrowser\.layer/g)?.length, 1);
  NodeAssert.equal(overlay.match(/ThreadTabs\.layer/g)?.length, 1);
  // Archiving or deleting a thread lets go of its tabs: the lifecycle follows upstream's
  // orchestrator's domain events, and the sweep of threads that are gone waits until commands are
  // ready, so a starting server never lets go of every thread's tabs.
  NodeAssert.match(lifecycle, /events: orchestrator\.streamDomainEvents\.pipe\(/);
  NodeAssert.match(lifecycle, /ready: startup\.awaitCommandReady\.pipe\(Effect\.ignore\),/);
  NodeAssert.match(
    service,
    /yield\* forkParked\(lifecycle\.ready\.pipe\(Effect\.andThen\(Effect\.sync\(\(\) => markReady\(\)\)\)\)\);/,
  );
});

// Plan DEV-6646, root decision 0191: on a Lazurio Environment T3's browser tools drive the
// Environment browser. Upstream's server browser is neither built nor advertised there, and the
// overlay's host registers as upstream's preferred preview host with upstream's page engine. The
// host lives in apps/server/src/lazurio; the seams are a few lines in upstream files.
NodeTest.test("T3's browser tools reach the Environment browser through their seams", async () => {
  const [server, environment, predicate, gate, host, connection, page, engine] = await Promise.all(
    [
      "apps/server/src/server.ts",
      "apps/server/src/environment/ServerEnvironment.ts",
      "apps/server/src/lazurio/lazurioEnvironment.ts",
      "apps/server/src/lazurio/serverBrowser.ts",
      "apps/server/src/lazurio/environmentBrowser.ts",
      "apps/server/src/lazurio/environmentBrowserConnection.ts",
      "apps/server/src/lazurio/environmentBrowserPage.ts",
      "apps/server/src/preview/ServerBrowserPage.ts",
    ].map(read),
  );
  // The overlay's one layer is the last of the routes and shares their one preview broker.
  const routes = server.slice(
    server.indexOf("const layerMakeRoutes = Layer.mergeAll("),
    server.indexOf("const layerMakeServer"),
  );
  const seam = routes.indexOf("\n  LazurioOverlay.layer,\n");
  NodeAssert.ok(seam > 0, "layerMakeRoutes must start the server overlay");
  // /mcp, in the same routes, sees the threads' strips through the overlay (Lazurio/t3code#200)
  // and has Buddy's Control Plane tool beside upstream's tools (plan LZD-0051).
  const mcpSeam = routes.indexOf(
    "\n  LazurioOverlay.withEnvironmentBrowserTabs(\n    LazurioOverlay.withControlPlaneTool(McpHttpServer.layerTools),\n  ).pipe(\n",
  );
  NodeAssert.ok(mcpSeam > 0, "layerMakeRoutes must hand /mcp the threads' strips");
  NodeAssert.equal(server.match(/LazurioOverlay/g)?.length, 4);
  NodeAssert.equal(server.match(/McpHttpServer\.layer/g)?.length, 1);
  NodeAssert.ok(seam < routes.indexOf("Layer.provide(PreviewAutomationBroker.layer)"));
  // One predicate, T3CODE_LAZURIO_FOLDER, decides where the Environment browser is the browser.
  NodeAssert.match(predicate, /export const LAZURIO_FOLDER_ENV = "T3CODE_LAZURIO_FOLDER";/);
  NodeAssert.match(predicate, /return \(environment\[LAZURIO_FOLDER_ENV\] \?\? ""\) !== "";/);
  for (const source of [gate, host]) {
    NodeAssert.match(
      source,
      /import \{ isLazurioEnvironment \} from "\.\/lazurioEnvironment\.ts";/,
    );
  }
  // There upstream's server browser is never built: no broker registration, no Chromium. Its one
  // construction goes through the gate, which elsewhere is upstream's layer as it is. Since v0.1.3
  // it shares upstream's agent-turn activity with RunExecutionService by layer memoization (pingdotgg/t3code#25184).
  NodeAssert.match(
    server,
    /\/\/ The same activity instance RunExecutionService reports to, by layer memoization\.\n(?:\s+\/\/[^\n]*\n)*\s+Layer\.provide\(\n\s+LazurioServerBrowser\.gate\(\n\s+ServerBrowser\.layer\.pipe\(\n\s+Layer\.provide\(Layer\.merge\(DesktopBrowserChannel\.layer, PreviewAgentActivity\.layer\)\),\n\s+\),\n\s+\),\n\s+\),/,
  );
  NodeAssert.equal(server.match(/ServerBrowser\.layer/g)?.length, 1);
  NodeAssert.equal(server.match(/LazurioServerBrowser\.gate\(/g)?.length, 1);
  NodeAssert.match(
    gate,
    /Effect\.map\(isLazurioEnvironment, \(lazurio\) =>\n\s+lazurio \? Layer\.succeed\(ServerBrowser\.ServerBrowser, disabled\) : upstream,/,
  );
  // Nor is it advertised there, so no client opens a server tab.
  NodeAssert.match(
    environment,
    /import \{ isLazurioEnvironment \} from "\.\.\/lazurio\/lazurioEnvironment\.ts";/,
  );
  NodeAssert.match(
    environment,
    /\n\s+\.\.\.\(\(yield\* isLazurioEnvironment\) \? \{\} : \{ serverBrowser: true, triage: true \}\),\n/,
  );
  NodeAssert.equal(environment.match(/serverBrowser/g)?.length, 1);
  // A Lazurio Environment triages nothing against upstream's source (Lazurio/t3code#147).
  NodeAssert.equal(environment.match(/triage: true/g)?.length, 1);
  // The host takes the server browser's place as upstream's preferred preview host, only on a
  // Lazurio Environment, and answers within 60 s: the broker gives a preferred host's open far
  // longer, for a first install of its own browser, which this host never does.
  NodeAssert.match(
    host,
    /\.connect\(\n\s+\{\n\s+clientId: SERVER_BROWSER_AUTOMATION_CLIENT_ID,\n\s+environmentId,\n\s+supportedOperations: \[\.\.\.PREVIEW_AUTOMATION_SERVER_OPERATIONS\],\n\s+\},[^]*?\{ preferred: true \},/,
  );
  NodeAssert.match(
    host,
    /if \(!\(yield\* isLazurioEnvironment\)\) \{\n\s+yield\* threadTabs\.declare\(undefined\);\n\s+return \{ pages, tabs \};\n\s+\}/,
  );
  NodeAssert.match(
    host,
    /const answerBudgetMs = \(timeoutMs: number\) =>\n\s+Math\.min\(timeoutMs - Math\.min\(1_000, Math\.ceil\(timeoutMs \/ 10\)\), 60_000\);/,
  );
  NodeAssert.match(host, /const budget = answerBudgetMs\(request\.timeoutMs\);/);
  NodeAssert.match(host, /path\.join\(home, "\.local", "bin", "lazurio"\)/);
  NodeAssert.match(host, /args: \["browser", "link", "--json"\]/);
  // Pages are driven by upstream's engine. Asked for "display", it measures a window Playwright
  // does not emulate, as the Environment browser's are (pingdotgg/t3code#19913), so the host asks for it; the
  // engine's own test runs in the fork CI's fixed gate.
  NodeAssert.match(
    connection,
    /import \* as ServerBrowserPage from "\.\.\/preview\/ServerBrowserPage\.ts";/,
  );
  NodeAssert.match(connection, /\n\s+renderScale: "display",\n/);
  NodeAssert.equal(connection.match(/renderScale/g)?.length, 1);
  NodeAssert.match(engine, /if \(input\.renderScale !== "display"\)/);
  // A snapshot asked for at full resolution gets the uncapped capture too, as on upstream's host
  // (ServerBrowser.ts); the host's CDP test does not run in the fork CI.
  NodeAssert.match(
    connection,
    /\n\s+fullScreenshot: \(input as PreviewAutomationSnapshotInput \| undefined\)\?\.fullScreenshot,\n/,
  );
  NodeAssert.match(engine, /\n\s+full: input\.fullScreenshot \? full : undefined,\n/);
  // The host's copy of upstream's page diagnostics drops data: payloads as upstream's host does
  // (pingdotgg/t3code#22156): they would reach tool results and provider logs.
  NodeAssert.match(page, /\n\s+url: withoutDataPayload\(request\.url\(\)\),\n/);
  NodeAssert.match(page, /\n\s+url: withoutDataPayload\(response\.url\(\)\),\n/);
  NodeAssert.match(page, /\n\s+text: consoleText\(message\)\.slice\(0, 2_000\),\n/);
  // The Environment browser stays the Environment's own: Playwright keeps its overrides off the
  // default context, and neither the host nor the engine adds a context, script, binding or user
  // agent of its own.
  NodeAssert.match(
    connection,
    /connectOverCDP\(endpoint, \{ noDefaults: true, timeout: 15_000 \}\)/,
  );
  NodeAssert.match(connection, /browser\.contexts\(\)\[0\]/);
  for (const source of [host, connection, page, engine]) {
    NodeAssert.doesNotMatch(
      source,
      /\.newContext\(|\.launch(?:PersistentContext)?\(|\.addInitScript\(|\.exposeBinding\(|\.exposeFunction\(|userAgent:|\.setExtraHTTPHeaders\(|\.emulateMedia\(/,
    );
  }
});

// Plan DEV-6646: another Lazurio Environment's view of a tab, where an agent works over SSH. The
// server's Environment browser host answers preview_open of such a view without loading it, and
// the web opens it as a marked tab of the right panel. Both read a view's address with one
// function, which each holds a copy of.
NodeTest.test("the server and the web read a Lazurio browser view's address alike", async () => {
  const [server, web] = await Promise.all([
    import("../apps/server/src/lazurio/browserView.ts"),
    import("../apps/web/src/lazurio/browserView.ts"),
  ]);
  NodeAssert.equal(web.lazurioBrowserView.toString(), server.lazurioBrowserView.toString());
  // Both run F50 point 2's one table of view addresses: the server's host and the web's panel.
  NodeAssert.equal(
    await read("apps/web/src/lazurio/viewAddressCases.ts"),
    await read("apps/server/src/lazurio/viewAddressCases.ts"),
  );
  const targetId = "0123456789abcdef".repeat(2);
  NodeAssert.deepEqual(
    server.lazurioBrowserView(`https://browser.vm-01.acme.lazurio.io/t/${targetId}`),
    {
      view: `https://browser.vm-01.acme.lazurio.io/t/${targetId}`,
      origin: "https://browser.vm-01.acme.lazurio.io",
      targetId,
      owner: "acme",
      environment: "vm-01",
      personal: false,
    },
  );
  for (const address of [
    `https://browser.example-person.lazurio.io/t/${targetId}`,
    `https://browser.example-person.lazurio.io/t/${targetId}?`,
    `https://browser.example-person.lazurio.io:8443/t/${targetId}`,
    // F50 takes a base of one or two DNS labels only.
    `https://browser.a.vm-01.acme.lazurio.io/t/${targetId}`,
    `https://browser.-vm-01.acme.lazurio.io/t/${targetId}`,
    `https://t3code.example-person.lazurio.io/t/${targetId}`,
    "not an address",
  ]) {
    NodeAssert.deepEqual(
      web.lazurioBrowserView(address),
      server.lazurioBrowserView(address),
      address,
    );
  }
});

// Root decision 0210, point 5: the timeline and Buddy's day pane hide the same messages, so a day
// never opens with a message the timeline still holds back. The server and the web each hold this
// one file.
NodeTest.test("the server and the web decide alike which messages the person sees", async () => {
  const [server, web] = await Promise.all([
    read("apps/server/src/lazurio/actingSenderVisibility.ts"),
    read("apps/web/src/lazurio/actingSenderVisibility.ts"),
  ]);
  NodeAssert.equal(web, server);
  const days = await read("apps/server/src/lazurio/buddySurfaceDays.ts");
  NodeAssert.match(days, /if \(!personSeesMessage\(message, at, record\)\) continue;/);
});

// The seams are lines in upstream files: preview_open's result schema and the panel store. The
// server tells the web of the tabs itself, through the thread's strip, never through the thread's
// activities (task 501).
NodeTest.test("another Environment's tabs and agent-opened tabs reach the panel", async () => {
  const [host, tools, component, threadTabs] = await Promise.all(
    [
      "apps/server/src/lazurio/environmentBrowser.ts",
      "apps/server/src/mcp/toolkits/preview/tools.ts",
      "apps/web/src/lazurio/LazurioEnvironmentBrowser.tsx",
      "apps/web/src/lazurio/threadTabs.ts",
    ].map(read),
  );
  // Another Environment's view is answered before this browser, the CLI or a tab is touched, and
  // goes to the thread's devices as a live event, never into a holder file.
  const open = host.slice(
    host.indexOf('const open = Effect.fn("LazurioEnvironmentBrowser.open")('),
  );
  const answer = open.indexOf(
    "return yield* foreignOpen(request.threadId, foreign, reveals(input));",
  );
  NodeAssert.ok(answer > 0, "preview_open must answer another Environment's view");
  for (const step of ["yield* liveTab(", "yield* newWindow(", "yield* threadWindow("]) {
    NodeAssert.ok(answer < open.indexOf(step), step);
  }
  NodeAssert.match(
    host,
    /threadTabs\.foreign\(threadId, \{ tabId: view\.targetId, view: view\.view \}, visible\)/,
  );
  NodeAssert.match(
    host,
    /return view !== null && view\.origin !== ownViewOrigin \? view : undefined;/,
  );
  NodeAssert.match(
    host,
    /ownViewOrigin = viewOriginOf\(declaration\.value\.link\);\n\s+yield\* threadTabs\.declare\(ownViewOrigin\);/,
  );
  // Any other operation on such a tab fails with the host's advice, which reaches the agent.
  NodeAssert.match(host, /if \(requested !== undefined\) yield\* notForeign\(requested\);/);
  NodeAssert.match(
    host,
    /const foreignTab = \(view: LazurioBrowserView\) =>\n\s+failure\(\n\s+"PreviewAutomationExecutionError",/,
  );
  // The answer's view and advice survive preview_open's result encoding.
  NodeAssert.match(
    tools,
    /success: Schema\.Struct\(\{\n\s+\.\.\.PreviewAutomationStatus\.fields,\n\s+view: Schema\.optional\(Schema\.String\),\n\s+message: Schema\.optional\(Schema\.String\),\n\s+\}\),/,
  );
  // Every tab preview_open opens here is answered with this Environment's view of it, on the origin
  // its declaration names, and the tool's description says who opens that address: a person
  // without the inline preview, in the desktop or mobile app (Lazurio/t3code#88).
  NodeAssert.match(
    host,
    /const ownView = \(targetId: string\) =>\n\s+ownViewOrigin === undefined \? \{\} : \{ view: `\$\{ownViewOrigin\}\/t\/\$\{targetId\}` \};/,
  );
  NodeAssert.match(
    open,
    /return \{\n\s+\.\.\.statusOf\(targetId, state, shown\(request\.threadId, targetId\)\),\n\s+\.\.\.ownView\(targetId\),\n\s+\};/,
  );
  const openTool = tools.slice(
    tools.indexOf('Tool.make("preview_open", {'),
    tools.indexOf("parameters: PreviewAutomationOpenInput,"),
  );
  NodeAssert.match(
    openTool,
    /\." \+\n(?:\s*\/\/[^\n]*\n)?\s+" When the result has a view, that is the address where a person sees the tab: someone without the inline preview, such as in the desktop or mobile app, opens it in their own browser\.",\n/,
  );
  // The web keeps of another Environment's tab only its id and view, and frames T3 by the origin
  // its request names (LazurioPlatform).
  NodeAssert.match(
    threadTabs,
    /id: tab\.id,\n\s+kind: "environment-browser",\n\s+view: tab\.view,/,
  );
  NodeAssert.equal(component.match(/<iframe\n/g)?.length, 1);
  NodeAssert.match(component, /\n\s+referrerPolicy="origin"\n/);
});

// Task 501: "+", Mod+T and the empty panel open Nová karta where the Environment's shell defines
// its element; elsewhere upstream's menu and empty state stay. The seams are RightPanelTabs's hook
// call, its two conditionals and one line in its Mod+T handler.
NodeTest.test('"+" and the empty panel open Nová karta through their seams', async () => {
  const [tabs, newTab, composerFocus, chatView] = await Promise.all(
    [
      "apps/web/src/components/RightPanelTabs.tsx",
      "apps/web/src/lazurio/LazurioNewTab.tsx",
      "apps/web/src/components/chat/composerFocusRedirect.ts",
      "apps/web/src/components/ChatView.tsx",
    ].map(read),
  );
  // Side chat hands Nová karta its promise, so its tab takes Nová karta's place once it opens.
  NodeAssert.match(
    chatView,
    /const openSideChatStable = useStableCallback\(\(\) => sideChat\.open\(\)\);/,
  );
  // "+" shows where upstream shows its menu, on every open panel, and opens Nová karta instead.
  NodeAssert.match(
    tabs,
    /\{props\.open !== false && lazurio\.newTab \? <Lazurio\.NewTabButton \/> : null\}\n\s+\{props\.open !== false && canAddSurface && !lazurio\.newTab \? \(\n\s+<Menu open=\{addSurfaceMenuOpen\}/,
  );
  // Mod+T opens a Nová karta tab where "+" would, before upstream opens its menu; a held key adds
  // none. Both keydown and desktop menu action route through Lazurio.openNewTab().
  NodeAssert.match(
    tabs,
    /const onNewSurfaceKeyDown = useEffectEvent\(\(event: KeyboardEvent\) => \{[^]*?if \(!event\.repeat && !addSurfaceMenuOpen\) \{\n\s+if \(Lazurio\.openNewTab\(\)\) return;\n\s+addSurfaceTriggerRef\.current\?\.focus\(\);/,
  );
  NodeAssert.equal(tabs.match(/Lazurio\.openNewTab\(/g)?.length, 2);
  NodeAssert.match(
    tabs,
    /\{props\.activeSurfaceId === null && lazurio\.newTab \? \(\n\s+<Lazurio\.NewTab \/>\n\s+\) : props\.activeSurfaceId === null \? \(\n\s+<RightPanelEmptyState/,
  );
  // The element by its name, its tools upstream's own actions without Browser, its choice in place.
  NodeAssert.match(newTab, /export const NEW_TAB_ELEMENT = "lazurio-new-tab";/);
  NodeAssert.match(newTab, /action\.available && \(action\.key \?\? action\.label\) !== "Browser"/);
  NodeAssert.match(
    newTab,
    /entry\.available &&\s*\(entry\.key \?\? entry\.label\) !== "Browser" &&\s*toolId\(entry\.key \?\? entry\.label\) === id/,
  );
  NodeAssert.match(newTab, /customElements\s*\.whenDefined\(NEW_TAB_ELEMENT\)/);
  NodeAssert.doesNotMatch(newTab, /focus-address|focusAddress|\blang:/);
  // The composer's type-to-focus runs first once the panel opens after page load, and since v0.1.2
  // it leaves the letters a launcher declares in data-surface-launcher-keys (pingdotgg/t3code#22898). Nová karta
  // declares its tools' letters the same way, while it waits for the browser and once it is shown,
  // or the composer would take them.
  NodeAssert.match(
    composerFocus,
    /const SURFACE_LAUNCHER_KEYS_ATTRIBUTE = "data-surface-launcher-keys";/,
  );
  NodeAssert.match(newTab, /const launcherKeys = tools\.map\(\(tool\) => tool\.key\)\.join\(""\);/);
  NodeAssert.match(
    newTab,
    /<div\n\s+aria-label=\{czech \? "Nová karta" : "New tab"\}\n\s+className="flex min-h-0 w-full flex-1 outline-none"\n\s+data-surface-launcher-keys=\{launcherKeys\}\n\s+data-workspace-focus-default\n\s+tabIndex=\{0\}\n\s+>\n\s+<Empty className="min-h-0">/,
  );
  NodeAssert.match(
    newTab,
    /\n\s+"aria-label": czech \? "Nová karta" : "New tab",\n[^]*?\n\s+"data-surface-launcher-keys": launcherKeys,\n(?:\s+\/\/[^\n]*\n)?\s+"data-workspace-focus-default": "",\n\s+tabIndex: 0,\n/,
  );
});

// The panel has no head row (approved by the Admin on 2026-10-13): the view's own bar is its only
// toolbar, and "Open in new tab" and "Reload" move into the strip tab's menu, before upstream's close
// items. The seams are the menu's action type, one call for the items and one for the action.
NodeTest.test("the strip tab's menu opens and reloads a tab's view through its seams", async () => {
  const [tabs, component] = await Promise.all(
    [
      "apps/web/src/components/RightPanelTabs.tsx",
      "apps/web/src/lazurio/LazurioEnvironmentBrowser.tsx",
    ].map(read),
  );
  NodeAssert.match(tabs, /\n {2}\| "close-all"\n {2}\| Lazurio\.TabMenuAction;\n/);
  NodeAssert.match(
    tabs,
    /\n\s+items\.push\(\.\.\.Lazurio\.tabMenuItems\(surface\)\);\n\s+items\.push\(\n\s+selectedIds\.includes\(surface\.id\)\n\s+\? \{ id: "close-selected", label: gt`Close selected tabs` \}\n\s+: \{ id: "close", label: gt`Close` \},/,
  );
  NodeAssert.match(
    tabs,
    /\n\s+case null:\n\s+break;\n\s+default:\n\s+Lazurio\.runTabMenuAction\(action, surface\);\n\s+\}/,
  );
  NodeAssert.equal(tabs.match(/Lazurio\.(tabMenuItems|runTabMenuAction)\(/g)?.length, 2);
  // The view opens in a tab of its own, which never reaches back into T3 Code.
  NodeAssert.match(component, /window\.open\(view, "_blank", "noopener"\)/);
});

// The Environment pairs its own browser (the Admin's decision of 2026-10-17): without a credential
// the web's auth gate asks its own origin for one, which the Launchpad mints with `t3 lazurio
// pairing`, and exchanges it like any bootstrap credential. A signed-in browser never asks. The
// seam is one call in upstream's auth gate.
NodeTest.test("the Environment pairs its own browser through its seam", async () => {
  const [gate, pairing, cli] = await Promise.all(
    [
      "apps/web/src/environments/primary/auth.ts",
      "apps/web/src/lazurio/environmentPairing.ts",
      "apps/server/src/lazurio/cli.ts",
    ].map(read),
  );
  // A signed-in browser keeps upstream's early return.
  NodeAssert.match(
    gate,
    /if \(currentSession\.authenticated && !urlCredential\) \{\n\s+return \{ status: "authenticated" \};\n/,
  );
  // The Environment's credential is the third source, after a link's and the desktop app's.
  NodeAssert.match(
    gate,
    /const bootstrapCredential =\n\s+urlCredential \?\?\n\s+getDesktopBootstrapCredential\(\) \?\?\n(?:\s*\/\/[^\n]*\n)*\s+\(await fetchEnvironmentPairingCredential\(\)\);\n/,
  );
  NodeAssert.equal(gate.match(/\bfetchEnvironmentPairingCredential\(/g)?.length, 1);
  // Only from this page's own origin over HTTPS, never through a redirect or from the desktop app.
  NodeAssert.match(pairing, /const ENVIRONMENT_PAIRING_PATH = "\/\.lazurio\/chat\/pairing";/);
  NodeAssert.match(pairing, /credentials: "same-origin",\n\s+redirect: "error",/);
  NodeAssert.match(
    pairing,
    /if \(window\.desktopBridge !== undefined \|\| window\.location\.protocol !== "https:"\) \{/,
  );
  NodeAssert.match(pairing, /fetchPairingCredential\(window\.location\.origin, /);
  // The operator's scopes are upstream's standard ones without relay:write: since v0.1.1 they hold
  // access:read and access:write (pingdotgg/t3code#20432), so these are v0.1.0's 15 in their order, and cli.test.ts
  // lists them literally, so a change of upstream's standard set is a review.
  NodeAssert.match(
    cli,
    /const OPERATOR_PAIRING_SCOPES = AuthStandardClientScopes\.filter\(\n\s+\(scope\) => scope !== AuthRelayWriteScope,\n\);/,
  );
  NodeAssert.doesNotMatch(cli, /AuthAdministrativeScopes/);
  NodeAssert.match(cli, /scopes: OPERATOR_PAIRING_SCOPES,/);
  NodeAssert.match(cli, /operatorPairing: true/);
  NodeAssert.ok(overlayMayChange("apps/web/src/environments/primary/auth.ts"));
});

// Root decision 0210, addendum 3 (rows 20 and 21): agents work with threads as the owner through
// `t3 thread`, `t3 request`, `t3 queue` and `t3 events`, and a headless MCP client gets a ceiling from
// `t3 auth session issue`. Upstream has its own `t3 thread` (pingdotgg/t3code#22732), so binCli.ts
// merges it into one group (lazurioThreadCommand); `send --wait` reuses upstream's readers.
NodeTest.test("agents work with threads through the agent CLI's seams", async () => {
  const [bin, auth, environmentAuth, mcpService, connection, lazurioCli, agentCli, upstreamThread] =
    await Promise.all(
      [
        "apps/server/src/binCli.ts",
        "apps/server/src/cli/auth.ts",
        "apps/server/src/auth/EnvironmentAuth.ts",
        "apps/server/src/mcp/OrchestratorMcpService.ts",
        "apps/server/src/lazurio/agentCliConnection.ts",
        "apps/server/src/lazurio/cli.ts",
        "apps/server/src/lazurio/agentCli.ts",
        "apps/server/src/cli/thread.ts",
      ].map(read),
    );
  NodeAssert.match(
    bin,
    /import \{ agentCliCommands, lazurioThreadCommand \} from "\.\/lazurio\/agentCli\.ts";/,
  );
  NodeAssert.match(bin, /\n\s+\.\.\.agentCliCommands,\n/);
  // One `thread` group: upstream's, taken whole, never registered beside it.
  NodeAssert.equal(bin.match(/\bthreadCommand\b/g)?.length, 2);
  NodeAssert.match(bin, /\n\s+lazurioThreadCommand\(threadCommand\),\n/);
  NodeAssert.match(
    agentCli,
    /export const agentCliCommands = \[requestCommand, queueCommand, eventsCommand\] as const;/,
  );
  NodeAssert.match(agentCli, /\.filter\(\(command\) => !names\.has\(command\.name\)\)/);
  // `send` queues unless told otherwise, as upstream's does.
  NodeAssert.match(
    agentCli,
    /mode: Flag\.Literals\("mode", \["auto", "queue", "steer", "restart"\]\)\.pipe\([^]*?Flag\.withDefault\("queue"\),/,
  );
  NodeAssert.match(upstreamThread, /\nexport const waitForRun = Effect\.fn\(/);
  NodeAssert.match(upstreamThread, /\nexport const runResultText = Effect\.fn\(/);
  // The commands' own sessions under their own label, the namespace agents' send keys live in;
  // never upstream's MCP client session (`t3 thread cli`), whose namespace is per command.
  NodeAssert.match(connection, /export const AGENT_CLI_SESSION_LABEL = "t3 agent cli";/);
  NodeAssert.match(
    connection,
    /\.issueSession\(\{\n\s+\.\.\.input,\n\s+ttl,\n\s+label: AGENT_CLI_SESSION_LABEL,\n/,
  );
  NodeAssert.doesNotMatch(connection, /issueMcpClientSession|withThreadTools/);
  NodeAssert.match(connection, /mcpToolSession\(\{\n[^]*?\n\s+clientName: "t3-agent-cli",\n/);
  NodeAssert.match(auth, /Flag\.Literals\("runtime-mode-ceiling", RuntimeMode\.literals\)/);
  NodeAssert.match(auth, /yield\* checkRuntimeModeCeiling\(flags\);/);
  NodeAssert.match(environmentAuth, /export const MCP_CLIENT_SUBJECT = "mcp-client";/);
  NodeAssert.match(environmentAuth, /runtimeModeCeiling: input\.runtimeModeCeiling/);
  NodeAssert.match(mcpService, /export function listItemFromShell\(/);
  // On /mcp the CLI is a full-access client, the most an approved agent may be; on the person's
  // client surface it holds the orchestration scopes alone, never access or relay.
  NodeAssert.match(
    connection,
    /scopes: mcpClientScopes\("full-access"\),\n\s+runtimeModeCeiling: "full-access",/,
  );
  NodeAssert.match(
    connection,
    /const OWNER_SCOPES = \[AuthOrchestrationReadScope, AuthOrchestrationOperateScope\];/,
  );
  NodeAssert.doesNotMatch(
    connection,
    /AuthAdministrativeScopes|AuthAccessWriteScope|AuthRelayWriteScope/,
  );
  NodeAssert.match(lazurioCli, /agentCli: true/);
  for (const file of [
    "apps/server/src/binCli.ts",
    "apps/server/src/cli/auth.ts",
    "apps/server/src/cli/thread.ts",
    "apps/server/src/auth/EnvironmentAuth.ts",
    "apps/server/src/mcp/OrchestratorMcpService.ts",
  ])
    NodeAssert.ok(overlayMayChange(file), file);
});

// Root decision 0211 (row 22): agents ask people through the question tool. Codex's feature for
// request_user_input in Default mode leads every app-server's arguments, so launch arguments can turn
// it off and config.toml stays untouched (0161). Every turn's context says to ask with the tool and,
// since T3 sends no mode text (pingdotgg/t3code#24737), that it overrides Codex's own Default text.
NodeTest.test("agents ask people through the question tool through its seams", async () => {
  const [adapter, instructions, source, questionTool] = await Promise.all([
    read("apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts"),
    read("apps/server/src/provider/CodexDeveloperInstructions.ts"),
    read("apps/server/src/lazurio/questionTool.ts"),
    import("../apps/server/src/lazurio/questionTool.ts"),
  ]);
  NodeAssert.deepEqual(questionTool.CODEX_APP_SERVER_ARGS, [
    "-c",
    "features.default_mode_request_user_input=true",
  ]);
  NodeAssert.match(
    adapter,
    /\n\s+args: \[\n\s+\/\/ Lazurio overlay \(root decision 0211\)[^\n]*\n\s+\.\.\.LazurioQuestionTool\.CODEX_APP_SERVER_ARGS,\n\s+\.\.\.args,\n\s+\],/,
  );
  NodeAssert.equal(adapter.match(/LazurioQuestionTool\./g)?.length, 1);
  NodeAssert.match(
    instructions,
    /\n {4}\.\.\.LazurioQuestionTool\.codexAdditionalContext,\n {2}\};\n\}\n$/,
  );
  NodeAssert.doesNotMatch(instructions, /plain-text question/);
  NodeAssert.deepEqual(Object.keys(questionTool.codexAdditionalContext), ["lazurio_questions"]);
  NodeAssert.equal(questionTool.codexAdditionalContext.lazurio_questions.kind, "application");
  NodeAssert.match(
    questionTool.codexAdditionalContext.lazurio_questions.value,
    /This overrides what your collaboration mode says about asking\./,
  );
  // Only constants: the module reads and writes nothing, Codex's config files included.
  NodeAssert.doesNotMatch(source, /^import /m);
  for (const file of [
    "apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts",
    "apps/server/src/provider/CodexDeveloperInstructions.ts",
  ])
    NodeAssert.ok(overlayMayChange(file), file);
});

// Root decision 0210 (row 24): an agent sends `t3 thread send` again after a crash.
// The key is the MCP tool's clientRequestId, idempotent per MCP client's namespace; server.ts puts
// only the agent commands' sessions in one namespace, where the key is digested with the thread and
// the sender. Buddy's thread is found or made behind one overlay route.
NodeTest.test(
  "an agent command's idempotency key and Buddy's thread keep their seams",
  async () => {
    const [server, requests, agentCli, connection, lazurioCli, mcpService, sendState] =
      await Promise.all(
        [
          "apps/server/src/server.ts",
          "apps/server/src/lazurio/agentCliRequests.ts",
          "apps/server/src/lazurio/agentCli.ts",
          "apps/server/src/lazurio/agentCliConnection.ts",
          "apps/server/src/lazurio/cli.ts",
          "apps/server/src/mcp/OrchestratorMcpService.ts",
          "apps/server/src/lazurio/agentCliSendState.ts",
        ].map(read),
      );
    NodeAssert.match(
      server,
      /Layer\.provide\(withAgentCliRequestNamespace\(McpOAuth\.layerMcpClientAuthenticator\)\),/,
    );
    NodeAssert.equal(server.match(/McpOAuth\.layerMcpClientAuthenticator/g)?.length, 1);
    NodeAssert.match(connection, /export const AGENT_CLI_SESSION_LABEL = "t3 agent cli";/);
    NodeAssert.match(connection, /label: AGENT_CLI_SESSION_LABEL/);
    NodeAssert.match(
      requests,
      /scope\.client\?\.label !== AGENT_CLI_SESSION_LABEL\) return scope;/,
    );
    // An agent command's thread links stay t3-thread:// links, without the session's hosted app
    // link (upstream's `webOrigin` until v0.1.7).
    NodeAssert.match(
      requests,
      /const \{ hostedAppUrl: _hostedAppUrl, \.\.\.client \} = scope\.client;\n\s+return \{ \.\.\.scope, client, requestNamespace: AGENT_CLI_REQUEST_NAMESPACE \};/,
    );
    // sendOnce: the key's digest is the send's clientRequestId, then T3's receipt tells the outcome.
    NodeAssert.match(
      agentCli,
      /const sendKey = yield\* agentCliSendKey\(\{ threadId: input\.threadId, key \}\);/,
    );
    NodeAssert.match(agentCli, /const sent = yield\* Effect\.result\(input\.send\(sendKey\)\);/);
    NodeAssert.match(agentCli, /connection\.callTool\(\n\s+"t3_thread_send",/);
    // The key comes before the wait (row 21's `--wait`), and only a send whose run T3 names is
    // waited for: a repeat that answers "delivered" never waits, so an agent never waits twice.
    NodeAssert.match(
      agentCli,
      /const \{ result, waitable, followWakes \} = Option\.isNone\(flags\.idempotencyKey\)\n\s+\? \{ result: yield\* send\(\), waitable: true, followWakes: idle \}\n\s+: yield\* sendOnce\(/,
    );
    NodeAssert.match(
      agentCli,
      /return flags\.wait && waitable\n?\s*\? yield\* waitForSentRun\(connection, result, followWakes\)\n?\s*: result;/,
    );
    // Like upstream's send (pingdotgg/t3code#34696), a wait on a send into an idle thread also
    // follows the runs its background work wakes; the idle check comes before the send.
    NodeAssert.match(
      agentCli,
      /const idle = flags\.wait\n\s+\? yield\* threadIsIdle\(threadToolsOf\(connection\), ThreadId\.make\(flags\.threadId\)\)\n\s+: false;\n[^]*?const \{ result, waitable, followWakes \} =/,
    );
    // A key's repeat finds the thread busy with the first send's run, so it waits as the send T3
    // accepted found the thread: each send claims the key before it sends, only the claim's
    // holder sends, a send T3 refused before dispatching it releases its claim while any other
    // failure, such as a lost answer, keeps it, and every send reads the claim in force.
    NodeAssert.match(agentCli, /\.\.\.\(flags\.wait \? \{ followWakes: idle \} : \{\}\),/);
    NodeAssert.match(
      agentCli,
      /const claim = yield\* sendStateOf\(connection, \{\n\s+threadId: input\.threadId,\n\s+\.\.\.ids,\n\s+claim:\n\s+input\.followWakes === undefined \? \{ attempt \} : \{ attempt, followWakes: input\.followWakes \},\n\s+\}\);\n\s+if \(claim\?\.claimed === false\)\n\s+return yield\* agentCliFailure\(\n\s+"send_in_progress",[^]*?\);\n\s+const sent = yield\* Effect\.result\(input\.send\(sendKey\)\);\n[^]*?const refused = Result\.isFailure\(sent\) && UNSENT_FAILURES\.has\(sent\.failure\.code\);\n\s+const state = yield\* sendStateOf\(connection, \{\n\s+threadId: input\.threadId,\n\s+\.\.\.ids,\n\s+\.\.\.\(refused \? \{ release: attempt \} : \{\}\),\n\s+\}\);/,
    );
    NodeAssert.match(
      agentCli,
      /followWakes: state\?\.followWakes \?\? input\.followWakes \?\? false,/,
    );
    NodeAssert.match(
      agentCli,
      /const UNSENT_FAILURES: ReadonlySet<string> = new Set\(\[\n\s+"server_not_running",\n\s+"auth_unavailable",\n\s+"thread_not_found",\n\s+"thread_not_sendable",\n\s+"invalid_request",\n\s+"capability_denied",\n\s+"runtime_mode_escalation_denied",\n\s+"interaction_mode_escalation_denied",\n\]\);/,
    );
    NodeAssert.match(
      sendState,
      /if \(claim !== undefined \|\| release !== undefined\)\s+yield\* authenticateOverlayRoute\(AuthOrchestrationOperateScope\);/,
    );
    // The route claims and releases only while T3 has no receipt for the command, reading it and
    // claiming in one step; another attempt's claim holds the key until it ends or expires.
    NodeAssert.match(sendState, /export const CLAIM_TTL_MS = 5 \* 60 \* 1000;/);
    NodeAssert.match(sendState, /yield\* appends\.withPermits\(1\)\(/);
    NodeAssert.match(
      sendState,
      /const claimed = yield\* claimFor\(threadId, commandId, Option\.isSome\(receipt\), \{/,
    );
    NodeAssert.match(sendState, /if \(!accepted && request\.release !== undefined\) \{/);
    NodeAssert.match(
      sendState,
      /if \(accepted \|\| request\.claim === undefined\)\n\s+return \{ followWakes: current\?\.followWakes \?\? null \};/,
    );
    NodeAssert.match(
      sendState,
      /if \(current !== null && current\.attempt !== attempt && at - current\.at < CLAIM_TTL_MS\)\n\s+return \{ followWakes: null, claimed: false \};/,
    );
    NodeAssert.match(
      sendState,
      /if \(value\.kind === "claim"\) claim = value;\n\s+else if \(claim\?\.attempt === value\.attempt\) claim = null;/,
    );
    NodeAssert.match(
      agentCli,
      /delivery: "delivered",\n\s+commandId: ids\.commandId,\n\s+\},\n\s+waitable: false,/,
    );
    // What became of a keyed send is read from the overlay's own route, as the person's client with
    // the owner token, through the connection's HttpClient on this T3 home's loopback origin.
    NodeAssert.match(agentCli, /connection\.postRoute\(AGENT_CLI_SEND_STATE_ROUTE, request\)/);
    NodeAssert.match(connection, /postRoute: \(route, body\) =>\n\s+ownerToken\.pipe\(/);
    NodeAssert.match(connection, /HttpClientRequest\.post\(new URL\(route, origin\)\)/);
    NodeAssert.match(requests, /export const agentCliSendKey = /);
    NodeAssert.match(
      lazurioCli,
      /threadSendIdempotency: true,\n\s+threadSendOutcome: true,\n\s+buddyThread: true,/,
    );
    // The command asks what became of its send by the ids T3 derives from the key, so T3 must
    // still derive them as `<kind>:mcp:<namespace>:<operation>:<key>` (agentCliSendIds).
    NodeAssert.match(
      mcpService,
      /function stablePart\(value: string\): string \{\n\s+return encodeURIComponent\(value\);/,
    );
    for (const kind of ["command", "message"])
      NodeAssert.match(
        mcpService,
        new RegExp(
          `\\[\\n\\s+"${kind}",\\n\\s+"mcp",\\n\\s+stablePart\\(input\\.scope\\.requestNamespace\\),\\n\\s+stablePart\\(input\\.operation\\),\\n\\s+stablePart\\(input\\.requestKey\\),`,
        ),
      );
    NodeAssert.equal(mcpService.match(/operation: "thread-send",/g)?.length, 2);
    NodeAssert.ok(overlayMayChange("apps/server/src/server.ts"));
  },
);

// Row 38: unidirectional PeerLink policy (`Personal -> Work -> Team`) from
// `/etc/lazurio/lazurio.machine.json`, guarding inbound before TTL renewal, outbound on link and
// resolve, disabling "Link through", and suppressing web "Link back" / "Link through" without probes.
NodeTest.test(
  "unidirectional PeerLink policy (Personal -> Work -> Team) keeps its seams",
  async () => {
    const [
      contract,
      policy,
      serverEnv,
      envAuth,
      oauth,
      pairing,
      peerLinks,
      server,
      envCli,
      webPeerLinks,
      envMapLogic,
      envMap,
    ] = await Promise.all(
      [
        "packages/contracts/src/environment.ts",
        "apps/server/src/lazurio/peerLinkPolicy.ts",
        "apps/server/src/environment/ServerEnvironment.ts",
        "apps/server/src/auth/EnvironmentAuth.ts",
        "apps/server/src/auth/McpOAuth.ts",
        "apps/server/src/peer/PeerClientPairing.ts",
        "apps/server/src/peer/PeerLinks.ts",
        "apps/server/src/server.ts",
        "apps/server/src/cli/environment.ts",
        "apps/web/src/state/peerLinks.ts",
        "apps/web/src/components/settings/environmentsMap.logic.ts",
        "apps/web/src/components/settings/EnvironmentsMap.tsx",
      ].map(read),
    );
    NodeAssert.match(
      contract,
      /export const LazurioEnvironmentTier = Schema\.Literals\(\["personal", "work", "team"\]\);/,
    );
    NodeAssert.match(
      contract,
      /lazurioEnvironmentTier: ForwardCompatibleOptional\(LazurioEnvironmentTier\),/,
    );
    NodeAssert.match(
      policy,
      /const LAZURIO_MACHINE_IDENTITY_PATH = "\/etc\/lazurio\/lazurio\.machine\.json";/,
    );
    NodeAssert.match(server, /Layer\.provideMerge\(LazurioPeerLinkPolicy\.layer\),/);
    NodeAssert.match(envCli, /Layer\.provide\(LazurioPeerLinkPolicy\.layer\),/);
    NodeAssert.match(envAuth, /Layer\.provideMerge\(LazurioPeerLinkPolicy\.layer\),/);
    NodeAssert.match(serverEnv, /lazurioEnvironmentTier: peerLinkPolicy\.advertisedTier/);
    NodeAssert.match(serverEnv, /peerLinks: peerLinkPolicy\.allowsOutbound/);
    NodeAssert.match(serverEnv, /linkClientPairing: peerLinkPolicy\.allowsInbound/);
    NodeAssert.match(serverEnv, /peerLinkPairingCodes: peerLinkPolicy\.allowsInbound/);
    NodeAssert.match(serverEnv, /linkPairingForLink: peerLinkPolicy\.allowsLinkThrough/);
    // Inbound refusal runs BEFORE renewPeerLinkSession so a blocked token never extends its TTL.
    const inboundGuardIdx = envAuth.indexOf(
      "if (session.peerLink !== true) return client;\n          if (!peerLinkPolicy.allowsInbound)",
    );
    const renewIdx = envAuth.indexOf("yield* renewPeerLinkSession(");
    NodeAssert.ok(
      inboundGuardIdx >= 0 && inboundGuardIdx < renewIdx,
      "inbound PeerLink refusal must run before renewPeerLinkSession",
    );
    NodeAssert.match(oauth, /if \(peerLink && !peerLinkPolicy\.allowsInbound\)/);
    NodeAssert.match(pairing, /if \(!peerLinkPolicy\.allowsInbound\)/);
    NodeAssert.match(
      pairing,
      /if \(request\.link !== undefined && !peerLinkPolicy\.allowsLinkThrough\)/,
    );
    NodeAssert.match(pairing, /!peerLinkPolicy\.allowsLinkThrough\n\s+\? Effect\.fail\(/);
    NodeAssert.match(peerLinks, /yield\* peerLinkPolicy\.allowOutboundTarget\(peer\);/);
    NodeAssert.equal(
      peerLinks.match(/peerLinkPolicy\.allowOutboundTarget\(/g)?.length,
      2,
      "both linkWith and resolve must check allowOutboundTarget",
    );
    NodeAssert.match(webPeerLinks, /isUnidirectionalEnvironment\(/);
    NodeAssert.match(envMapLogic, /unidirectionalLinks\?: boolean;/);
    NodeAssert.match(envMap, /unidirectionalLinks/);
    for (const file of [
      "packages/contracts/src/environment.ts",
      "apps/server/src/environment/ServerEnvironment.ts",
      "apps/server/src/auth/EnvironmentAuth.ts",
      "apps/server/src/auth/McpOAuth.ts",
      "apps/server/src/peer/PeerClientPairing.ts",
      "apps/server/src/peer/PeerLinks.ts",
      "apps/server/src/server.ts",
      "apps/server/src/cli/environment.ts",
      "apps/web/src/state/peerLinks.ts",
      "apps/web/src/components/settings/environmentsMap.logic.ts",
      "apps/web/src/components/settings/EnvironmentsMap.tsx",
    ])
      NodeAssert.ok(overlayMayChange(file), file);
  },
);

// Row 39: a thread that asks a question wakes whoever waits on it. t3_thread_wait returns on one
// only when asked to, since older followers and `t3 thread wait` read a return as the run's end;
// the remote delegation follower always asks, and the orchestrator keeps its wakes.
NodeTest.test(
  "a thread waiting on a question wakes whoever waits on it through its seams",
  async () => {
    const [contract, threads, follower, orchestrator] = await Promise.all(
      [
        "packages/contracts/src/orchestratorMcp.ts",
        "apps/server/src/orchestration-v2/ThreadManagementService.ts",
        "apps/server/src/peer/RemoteDelegation.ts",
        "apps/server/src/orchestration-v2/Orchestrator.ts",
      ].map(read),
    );
    NodeAssert.match(contract, /untilQuestion: Schema\.optional\(/);
    NodeAssert.match(
      contract,
      /pendingQuestionIds: Schema\.optional\(Schema\.Array\(RuntimeRequestId\)\)/,
    );
    NodeAssert.match(
      threads,
      /\.\.\.\(untilQuestion \? \(\["runtime-request\.updated"\] as const\) : \[\]\)/,
    );
    NodeAssert.match(
      follower,
      /untilQuestion: true,\n\s+knownQuestionIds: questions\.get\(taskId\)\?\.pending \?\? \[\],/,
    );
    NodeAssert.match(
      orchestrator,
      /if \(childThreadId === null\) return task\.remoteChild === undefined;/,
    );
  },
);

// Buddy's window on the shared server renders Buddy's thread without T3's sidebar, command
// palette, or prompt drafts, adds timeline day lines and day jump, uses Buddy's composer
// placeholder, and adapts the right panel and terminal for framed and narrow full-screen windows.
NodeTest.test("Buddy's window on the shared server keeps its seams", async () => {
  const [root, index, layout, chat, timeline, composer, chatRouteCommands, surface, markdown] =
    await Promise.all(
      [
        "apps/web/src/routes/__root.tsx",
        "apps/web/src/routes/_chat.index.tsx",
        "apps/web/src/routes/_chat.tsx",
        "apps/web/src/components/ChatView.tsx",
        "apps/web/src/components/chat/MessagesTimeline.tsx",
        "apps/web/src/components/chat/ChatComposer.tsx",
        "apps/web/src/shortcuts/chatRouteCommands.ts",
        "apps/web/src/lazurio/BuddySurface.tsx",
        "apps/web/src/components/ChatMarkdown.tsx",
      ].map(read),
    );
  NodeAssert.match(root, /\{buddySurface \? null : <GuestShareDialogHost \/>\}/);
  NodeAssert.match(root, /\{buddySurface \? null : <UseInAnotherAppDialogHost \/>\}/);
  NodeAssert.equal(root.match(/<UseInAnotherAppDialogHost \/>/g)?.length, 1);
  NodeAssert.match(root, /\{buddySurface \? null : <ReopenClosedViewShortcut \/>\}/);
  NodeAssert.match(
    root,
    /const appShell = buddySurface \? \(\n\s+<BuddySurfaceLayout>\n\s+<Outlet \/>\n\s+<\/BuddySurfaceLayout>\n\s+\) : \(/,
  );
  NodeAssert.match(root, /enabled=\{primaryEnvironmentAuthenticated && !buddySurface\}/);
  NodeAssert.match(index, /if \(buddySurface\) return <BuddySurfaceIndex \/>;/);
  NodeAssert.doesNotMatch(layout, /ChatRouteGlobalShortcuts/);
  NodeAssert.match(
    chatRouteCommands,
    /!isCommandPaletteOpen\(\) &&\n(?:\s+\/\/[^\n]*\n)*\s+!isBuddySurfaceNow\(\),\n\s+context: /,
  );
  NodeAssert.equal(chatRouteCommands.match(/isBuddySurfaceNow/g)?.length, 2);
  NodeAssert.match(layout, /\{buddySurface \? null : <LazurioPromptDraft \/>\}/);
  NodeAssert.match(
    layout,
    /const toBuddysThread = useLeadsToBuddysThread\(\n\s+shownTarget\?\.kind === "server" && !modalOpen \? shownTarget\.threadRef : null,\n\s+\);/,
  );
  NodeAssert.match(
    layout,
    /\{toBuddysThread \? \(\n\s+<BuddySurfaceIndex \/>\n\s+\) : shownTarget \? \(/,
  );
  NodeAssert.match(composer, /\n\s+const buddyComposer = useBuddyComposer\(environmentId\);\n/);
  NodeAssert.match(
    composer,
    /\) : \(\n\s+\(buddyComposer\.placeholder \?\? gt`Ask anything\.\.\.`\)\n\s+\)\}/,
  );
  NodeAssert.match(
    composer,
    /: \(offeredPromptSuggestion \?\?\n\s+buddyComposer\.placeholder \?\?\n\s+m\(DEFAULT_COMPOSER_PLACEHOLDER\)\)/,
  );
  NodeAssert.match(
    chat,
    /\n\s+useBuddyChatShortcuts\(!buddyPanelsOffered, \{\n\s+enabled: activeThreadId !== null && !backgroundThread,/,
  );
  NodeAssert.doesNotMatch(chat, /\buseChatShortcuts\(/);
  NodeAssert.match(
    chat,
    /\n\s+wholeWindow: buddyWholeWindow,[\s\S]{0,80}\} = useBuddyPanels\(\);\n/,
  );
  NodeAssert.match(
    chat,
    /\n\s+useBuddyPanelEscape\(buddyWholeWindow && rightPanelOpen, toggleRightPanelStable\);\n/,
  );
  NodeAssert.match(
    chat,
    /inlinePanel: buddyPanelOpensItself\(!shouldUsePlanSidebarSheet, buddyFramed\),/,
  );
  NodeAssert.match(
    chat,
    /showMaximizeControl=\{!shouldUsePlanSidebarSheet && !buddyWholeWindow\}[\s\S]{0,400}\{buddyWholeWindow && rightPanelOpen \? \(\n\s+<BuddyBackToConversation label=\{buddyBackLabel\} onBack=\{toggleRightPanelStable\} \/>/,
  );
  NodeAssert.match(
    chat,
    /\n\s+const terminalUiState = useTerminalUiStateStore\(\(state\) =>\n\s+buddyTerminalUiState\(\n\s+!buddyPanelsOffered,\n\s+selectThreadTerminalUiState\(state\.terminalUiStateByThreadKey, routeThreadRef\),\n/,
  );
  NodeAssert.equal(chat.match(/\bselectThreadTerminalUiState\(/g)?.length, 1);
  NodeAssert.match(
    chat,
    /\n\s+const rightPanelState = useRightPanelStore\(\(state\) =>\n\s+buddyRightPanelState\(\n\s+!buddyPanelsOffered,\n\s+selectThreadRightPanelState\(state\.byThreadKey, activeThreadRef\),\n\s+buddyWholeWindow,\n/,
  );
  NodeAssert.equal(chat.match(/\bselectThreadRightPanelState\(/g)?.length, 1);
  NodeAssert.equal(timeline.match(/\buseBuddySurfaceMode\(/g)?.length, 1);
  NodeAssert.match(
    timeline,
    /const buddyDays = useBuddySurfaceMode\(activeThreadEnvironmentId\) === true;\n\s+const buddyDayLines = useBuddyDayLines\(rows, buddyDays\);/,
  );
  NodeAssert.match(
    timeline,
    /const navigateTimeline = \(\) => viewportRef\.current\?\.navigate\(\{ releasesFollow: true \}\);\n\s+useBuddyDayJump\(\{\n\s+buddy: buddyDays,\n\s+rows,\n\s+listRef,\n\s+onManualNavigation: navigateTimeline,\n\s+history: historyControls,\n\s+\}\);/,
  );
  NodeAssert.match(timeline, /buddyDays: \[\.\.\.buddyDayLines\.keys\(\)\]\.join\(\),/);
  NodeAssert.match(timeline, /<BuddyDayLine label=\{buddyDayLines\.get\(item\.id\)!\} \/>/);
  NodeAssert.match(timeline, /\n\s+data-timeline-root="true"\n/);
  NodeAssert.match(
    markdown,
    /\n\s+target=\{isSameDocumentLink \? undefined : "_blank"\}\n\s+rel=\{isSameDocumentLink \? undefined : "noopener noreferrer"\}\n/,
  );
  NodeAssert.match(surface, /link\.target === "_blank" && \(link\.protocol === "https:"/);
  NodeAssert.match(surface, /\n\s+return subscribeRenderedAppearance\(wear\);\n/);
  for (const file of [
    "apps/web/public/assets/avatar.webp",
    "apps/web/src/routes/__root.tsx",
    "apps/web/src/routes/_chat.index.tsx",
    "apps/web/src/routes/_chat.tsx",
    "apps/web/src/shortcuts/chatRouteCommands.ts",
    "apps/web/src/components/ChatView.tsx",
    "apps/web/src/components/chat/MessagesTimeline.tsx",
    "apps/web/src/components/chat/ChatComposer.tsx",
  ])
    NodeAssert.ok(overlayMayChange(file), file);
});

// Root decision 0210, plan DEV-6676 (row 26): in Buddy's surface the host page's last valid context
// is a chip above the composer; while it is there a message carries the page as a `lazurio-page`
// record with a reference in its text (row 23 projects it), shown as a page chip where T3 would call
// an unknown context unavailable.
NodeTest.test(
  "the page Buddy is asked from travels with the message through its seams",
  async () => {
    const [chat, send, logic, composerPresentation, chips] = await Promise.all(
      [
        "apps/web/src/components/ChatView.tsx",
        "apps/web/src/components/chat/useComposerSend.ts",
        "apps/web/src/components/ChatView.logic.ts",
        "apps/web/src/components/composerContextPresentation.tsx",
        "apps/web/src/components/chat/UserMessageContextChips.tsx",
      ].map(read),
    );
    // One useBuddyPage, in ChatView: removing the chip lives in its state, so the send hook gets
    // the record as an input (since v0.1.2 the send is useComposerSend.ts, pingdotgg/t3code#23062) and never calls
    // useBuddyPage itself, which would keep a page the person removed.
    NodeAssert.match(chat, /const buddyPage = useBuddyPage\(environmentId\);/);
    NodeAssert.equal(chat.match(/useBuddyPage\(/g)?.length, 1);
    NodeAssert.equal(send.match(/useBuddyPage\(/g)?.length ?? 0, 0);
    NodeAssert.match(chat, /\n\s+buddyPageRecord: buddyPage\.record,\n\s+\}\);/);
    NodeAssert.match(
      chat,
      /buddyPage\.record === null \|\| queuedRunEdit\.isEditing \? null : \(\n\s+<BuddyPageChip\n\s+label=\{buddyPage\.record\.label\}/,
    );
    // The page joins the text in one place only, the regular send, whose context gets its record
    // from that same text. The queued edit and the plan follow-up send their own text, which never
    // carries the page, so no path sends a reference without its record.
    NodeAssert.equal(send.match(/withPageReference\(/g)?.length, 1);
    NodeAssert.equal(chat.match(/withPageReference\(/g)?.length ?? 0, 0);
    // T3's messageTextForSend stays the person's own words, and the page joins a text of its own.
    // A failed send gives the composer back messageTextForSend, so a retry after the person removed
    // the chip, or after the host moved to another page, carries only the page of its record.
    NodeAssert.match(
      send,
      /messageText: messageTextForSend,\n\s+\} = sendSnapshot;\n(?:\s+\/\/.*\n)*\s+const pageTextForSend = withPageReference\(messageTextForSend, buddyPageRecord\)\.trim\(\);/,
    );
    // Only the record and the text on the wire, of the single and of the multi-model send, read
    // the page's text; neither restore of a failed send does.
    NodeAssert.equal(send.match(/\bpageTextForSend\b/g)?.length, 4);
    NodeAssert.equal(
      send.match(/text: pageTextForSend \|\| ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,/g)?.length,
      1,
    );
    NodeAssert.equal(send.match(/messageText: pageTextForSend,/g)?.length, 1);
    NodeAssert.match(
      send,
      /const buildOutgoingMessageContext = \(attachmentIds: ReadonlyArray<string>\) =>\n\s+withPageRecord\(\n\s+buildMessageContext\(\{[^]*?\}\),\n\s+buddyPageRecord,\n\s+pageTextForSend,\n\s+\);/,
    );
    NodeAssert.match(send, /restoreComposerDraft\(composerDraftTarget, sendSnapshot\);/);
    // Since v0.1.10 the composer gets back the snapshot's draftText (pingdotgg/t3code#33124).
    NodeAssert.match(send, /promptRef\.current = sendSnapshot\.draftText;/);
    NodeAssert.doesNotMatch(send, /promptRef\.current = pageTextForSend/);
    // The snapshot a failed send restores from holds no page.
    NodeAssert.doesNotMatch(logic, /buddyPage|pageTextForSend|withPageRe/);
    NodeAssert.match(
      composerPresentation,
      /fallback: \(kind, _entry, context\) =>\n\s+buddyPageReferenceChip\(kind, context\.label\) \?\?/,
    );
    NodeAssert.match(
      chips,
      /fallback: \(kind, _record, context\) =>\n\s+buddyPageReferenceChip\(kind, context\.reference\.label, context\.copyMarkdown\) \?\?/,
    );
    for (const file of [
      "apps/web/src/components/ChatView.tsx",
      "apps/web/src/components/chat/useComposerSend.ts",
      "apps/web/src/components/composerContextPresentation.tsx",
      "apps/web/src/components/chat/UserMessageContextChips.tsx",
    ])
      NodeAssert.ok(overlayMayChange(file), file);
  },
);

// Root decision 0210, evening addendum, point 5 (row 27): Buddy's steps show „Buddy za <user>“.
// Who acted is a claim of the session, read from the session alone through every seam below; one
// lost loses the mark, and one reading it elsewhere lets a session without the claim make it.
NodeTest.test("Buddy's steps carry who took them through their seams", async () => {
  const files = [
    "apps/server/src/auth/SessionStore.ts",
    "apps/server/src/auth/EnvironmentAuth.ts",
    "apps/server/src/auth/McpOAuth.ts",
    "apps/server/src/mcp/McpInvocationContext.ts",
    "apps/server/src/ws.ts",
    "apps/server/src/orchestration-v2/runtimeLayer.ts",
    "apps/web/src/components/chat/MessagesTimeline.tsx",
    "apps/web/src/components/chat/TimelineUserMessageRow.tsx",
    "apps/web/src/components/chat/TimelineWorkEntryRow.tsx",
  ];
  const [
    store,
    environmentAuth,
    oauth,
    invocation,
    ws,
    runtimeLayer,
    timeline,
    userMessageRow,
    workEntryRow,
  ] = await Promise.all(files.map(read));
  const [overlay, connection, senders] = await Promise.all(
    [
      "apps/server/src/lazurio/overlay.ts",
      "apps/server/src/lazurio/agentCliConnection.ts",
      "apps/server/src/lazurio/actingSenders.ts",
    ].map(read),
  );
  NodeAssert.match(store, /\n\s+act: Schema\.optionalKey\(ActingSender\),\n/);
  NodeAssert.match(
    store,
    /\.\.\.\(input\?\.actingSender \? \{ act: input\.actingSender \} : \{\}\),/,
  );
  NodeAssert.match(store, /\.\.\.\(claims\.act \? \{ actingSender: claims\.act \} : \{\}\),/);
  NodeAssert.match(
    environmentAuth,
    /\.\.\.\(input\?\.actingSender \? \{ actingSender: input\.actingSender \} : \{\}\),/,
  );
  // Both authenticated sessions, /mcp's and the client surface's, carry the claim of the token.
  NodeAssert.equal(
    environmentAuth.match(
      /\.\.\.\(session\.actingSender \? \{ actingSender: session\.actingSender \} : \{\}\),/g,
    )?.length,
    2,
  );
  NodeAssert.match(
    oauth,
    /\.\.\.\(client\.actingSender \? \{ actingSender: client\.actingSender \} : \{\}\),/,
  );
  NodeAssert.match(invocation, /readonly actingSender\?: ActingSender;/);
  // The client surface runs a dispatch, and only that, as the session that sent it.
  NodeAssert.equal(ws.match(/LazurioActingSenders\.actingAs\(/g)?.length, 1);
  NodeAssert.match(
    ws,
    /Effect\.provide\(intakeContext\),\n\s+\/\/ Lazurio overlay \(root decision 0210\)[^\n]*\n\s+LazurioActingSenders\.actingAs\(currentSession\),/,
  );
  NodeAssert.match(
    runtimeLayer,
    /const layerOrchestratorProvided = LazurioActingSenders\.recordSteps\(\n\s+LazurioManagedFolder\.guardCommands\(LazurioMessageClients\.recordClients\(Orchestrator\.layer\)\),\n\)/,
  );
  // Who acted comes from the session alone: the client surface's, else the MCP client's.
  NodeAssert.match(senders, /const surface = yield\* ClientSurfaceActingSender;/);
  NodeAssert.match(senders, /invocation\.value\.client\?\.actingSender/);
  // The route and Buddy's day pane read the record through the store the decorator writes.
  NodeAssert.match(
    overlay,
    /Layer\.mergeAll\(BuddySurfaceDays\.layer, ActingSendersRoute\.layer\)\.pipe\(\n\s+Layer\.provide\(ActingSenders\.layer\),/,
  );
  NodeAssert.match(
    connection,
    /\.\.\.\(actingSender === undefined \? \{\} : \{ actingSender \}\),/,
  );
  // The thread's rows pass the overlay right after upstream keeps them stable, so a held-back
  // message is in none of the places that draw them.
  NodeAssert.match(
    timeline,
    /const rows = useLazurioActingSenderRows\(\n\s+useStableRows\(rawRows, listIdentityKey\),\n\s+parseScopedThreadKey\(listIdentityKey\),\n\s+\);/,
  );
  NodeAssert.equal(timeline.match(/useLazurioActingSenderRows\(/g)?.length, 1);
  // The label stands in the fold of an agent's message, in place of its sender thread or "Agent".
  NodeAssert.match(
    userMessageRow,
    /const senderTitle = senderShell\?\.title\.trim\(\) \|\| row\.message\.linkedSender\?\.title\.trim\(\);/,
  );
  NodeAssert.match(
    userMessageRow,
    /<FoldedMessageHeader\n\s+icon=\{MessagesSquareIcon\}\n\s+label=\{\n(?:\s+\/\/[^\n]*\n)*\s+<LazurioActingSenderLabel\n[^]*?>\n\s+\{senderLabel\}\n\s+<\/LazurioActingSenderLabel>\n/,
  );
  NodeAssert.equal(userMessageRow.match(/<LazurioActingSenderLabel\b/g)?.length, 1);
  // The mark stands before the time of a work row, which a decided request is. Since v0.1.10 an
  // expandable row's chevron sits between them (pingdotgg/t3code#35549).
  NodeAssert.match(
    workEntryRow,
    /<LazurioActingSenderMark\n\s+environmentId=\{ctx\.activeThreadEnvironmentId\}\n\s+threadId=\{threadRef\?\.threadId\}\n\s+item=\{workEntry\.projectedItem\?\.item\}\n\s+\/>\n\s+\{canExpandProjectedItem \? \([^]*?\) : null\}\n\s+<\/>/,
  );
  NodeAssert.equal(workEntryRow.match(/<LazurioActingSenderMark\b/g)?.length, 1);
  for (const file of files) NodeAssert.ok(overlayMayChange(file), file);
});

// Lazurio/t3code#119, Lazurio/t3code#139 (row 30): a steer or restart into a turn that waits on the
// person's answer aborts the provider's pending callback, so resolveMessageDispatchIntent queues
// both while a runtime request is pending. The completion wake and queue promotion share that
// predicate; upstream's deferred steer (pingdotgg/t3code#34581) promotes through the latter.
NodeTest.test(
  "a steer waits behind a turn that waits on the person through its seams",
  async () => {
    const [policy, orchestrator, threadManagement] = await Promise.all([
      read("apps/server/src/orchestration-v2/CommandPolicy.ts"),
      read("apps/server/src/orchestration-v2/Orchestrator.ts"),
      read("apps/server/src/orchestration-v2/ThreadManagementService.ts"),
    ]);
    NodeAssert.match(
      policy,
      /\n\s+return projection\.runtimeRequests\.some\(\(request\) => request\.status === "pending"\);\n/,
    );
    NodeAssert.match(
      policy,
      /const mode = resolveDeliveryIntent\(projection, requestedMode, deliveryIntent\);\n\s+if \(mode\.type !== "steer_active" && mode\.type !== "restart_active"\) return mode;\n\s+if \(waitsOnPendingRequest\(projection\)\) return \{ type: "queue_after_active" \};\n\s+if \(mode\.type === "restart_active"\) return mode;\n/,
    );
    // message.dispatch reads the thread with its runtime requests and resolves the mode once.
    NodeAssert.match(
      orchestrator,
      /const readCommandProjection = [^]*?"providerTurns",\n\s+"runtimeRequests",\n/,
    );
    // Besides that one, only the plain send made while the turn starts and its delivery resolve
    // a mode: both through the same policy.
    NodeAssert.equal(orchestrator.match(/\bresolveMessageDispatchIntent\(/g)?.length, 3);
    // The server's one queued-message.promote-to-steer is upstream's deferred steer, which goes
    // through the promotion and its guard.
    NodeAssert.equal(orchestrator.match(/type: "queued-message\.promote-to-steer",/g)?.length, 1);
    NodeAssert.match(
      orchestrator,
      /type: "queued-message\.promote-to-steer",\n\s+commandId: CommandId\.make\(\n\s+`command:deferred-steer:/,
    );
    const promote = /const dispatchQueuedMessagePromoteToSteer = [^]*?\n {2}\}\);\n/.exec(
      orchestrator,
    )?.[0];
    NodeAssert.ok(promote, "the promote to a steer must stay one function");
    NodeAssert.match(promote, /\n\s+"runtimeRequests",\n/);
    NodeAssert.match(
      promote,
      /\n\s+if \(waitsOnPendingRequest\(projection\)\) \{\n[^]*?\n\s+const \{\n\s+steerWhenReadyRunId: _deferred,\n\s+steerWhenReadyIntent: _auto,\n\s+\.\.\.runsAfterAnswer\n\s+\} = queuedRun;\n[^]*?payload: \{ \.\.\.runsAfterAnswer, queuePosition: 1 \},\n\s+\}\);\n\s+return yield\* stopRunForQueuedCommand\(\{\n[^]*?targetRunId: undefined,\n\s+reason: "Queued behind a pending request",\n[^]*?\n\s+\}\n\s+yield\* emitEvent\(\{\n[^]*?yield\* dispatchSteerIntoRun\(\{/,
    );
    // Since v0.1.7 a delegated task's question steers a busy parent too (pingdotgg/t3code#29909):
    // the guard holds both behind a turn that waits on the person.
    NodeAssert.match(
      orchestrator,
      /\n\s+if \(\n\s+!freshContext &&[\s\S]{0,400}!waitsOnPendingRequest\(projection\) &&\n\s+\(delegatedCompletion !== undefined\n/,
    );
    NodeAssert.equal(orchestrator.match(/\bwaitsOnPendingRequest\(/g)?.length, 3);
    // Lazurio/t3code#170: a plain send queued only because the provider turn has not started
    // becomes upstream's deferred steer, never for a fresh session, /goal, a restart, a notice, a
    // completion wake or a maintenance command. The policy rules out a waiting request, /compact
    // and /logout; the adapter says only whether its provider can steer before a session reports.
    NodeAssert.match(
      orchestrator,
      /const awaitingTurn =\n\s+command\.deliveryIntent === "auto" &&\n\s+dispatchMode\.type === "queue_after_active" &&\n\s+!freshContext &&\n\s+goalCommand === null &&\n\s+queuedRunStop === undefined &&\n\s+notification === undefined &&\n\s+delegatedCompletion === undefined &&\n\s+!isNativeMaintenanceCommand\(command\) &&\n\s+!isSlashCommand\(command\) &&\n\s+command\.outputSchema === undefined\n\s+\? runAwaitingProviderTurn\(projection\)\n[^]*?const resolved = resolveMessageDispatchIntent\(projection, steer\);\n[^]*?resolved\.type === "steer_active" &&\n\s+turns !== undefined &&\n\s+\(turns\.supportsActiveSteering \|\|\n\s+\(turns\.supportsInterrupt && turns\.supportsSteeringByInterruptRestart\)\) &&\n[^]*?dispatchMode = steer;\n\s+steerWhenReadyIntent = "auto";\n\s+\}\n\s+\}\n\s+let steerWhenReadyRunId: RunId \| undefined;\n/,
    );
    // Once the turn runs, such a steer goes in only where an auto send would steer it then, by
    // the session's own capabilities; otherwise it stops deferring and runs as the next turn.
    NodeAssert.match(
      promote,
      /\n\s+if \(\n\s+queuedRun\.steerWhenReadyIntent === "auto" &&\n[^]*?turn\.status === "running",\n\s+\)\n\s+\) \{\n\s+const mode = resolveMessageDispatchIntent\(\n\s+yield\* readCommandProjection\(command\.threadId\),\n\s+\{ type: "queue_after_active" \},\n\s+"auto",\n\s+\);\n\s+if \(mode\.type !== "steer_active" \|\| mode\.targetRunId !== target\.id\) \{\n\s+const \{\n\s+steerWhenReadyRunId: _deferred,\n\s+steerWhenReadyIntent: _auto,\n\s+\.\.\.ownTurn\n\s+\} = queuedRun;\n[^]*?const waitsOnAnswer = waitsOnPendingRequest\(projection\);\n[^]*?payload: waitsOnAnswer \? \{ \.\.\.ownTurn, queuePosition: 1 \} : ownTurn,\n\s+\}\);\n\s+if \(!waitsOnAnswer\) return;\n\s+return yield\* stopRunForQueuedCommand\(\{\n[^]*?reason: "Queued behind a pending request",\n\s+now,\n\s+\}\);\n\s+\}\n\s+\}\n\s+\/\/ A compacting turn cannot take steering input/,
    );
    // A wait on a follow-up that the promotion steered follows it into the run it joined,
    // and that run settling wakes the wait.
    NodeAssert.match(
      threadManagement,
      /const joinedRun = Effect\.fnUntraced\(function\* \([^]*?if \(run\.status !== "cancelled" \|\| run\.startedAt !== null\) return undefined;\n\s+const \{ messages \} = yield\* getProjectThreadRecords\(input, \["messages"\], \{\n\s+messageIds: \[run\.userMessageId\],\n/,
    );
    NodeAssert.match(
      threadManagement,
      /let chainRuns = runs;\n\s+let run = latestRestartContinuation\(chainRuns, current\);\n\s+const visited = new Set<RunId>\(\[run\.id\]\);\n\s+for \(let hops = 0; hops < 16; hops\+\+\) \{\n\s+const joined = yield\* joinedRun\(chainRuns, run\);\n\s+if \(joined === undefined\) break;\n\s+chainRuns = joined\.runs;\n\s+run = latestRestartContinuation\(chainRuns, joined\.joined\);\n/,
    );
    NodeAssert.match(
      threadManagement,
      /stored\.event\.payload\.id === targetRunId \|\|\n[^]*?isTerminalRunStatus\(stored\.event\.payload\.status\) \|\|\n/,
    );
    for (const file of [
      "apps/server/src/orchestration-v2/CommandPolicy.ts",
      "apps/server/src/orchestration-v2/Orchestrator.ts",
      "apps/server/src/orchestration-v2/ThreadManagementService.ts",
      "packages/contracts/src/orchestrationV2.ts",
    ])
      NodeAssert.ok(overlayMayChange(file), file);
  },
);

// Row 40: each message a client socket sends is marked with that socket's client, and every turn
// and steer opens with `<message_origin>` naming the client, linked thread, or T3 notice (or
// projects Buddy's host-page record when present).
NodeTest.test("each message's origin reaches the agent through its seams", async () => {
  const [ws, turnStart, turnControl, buddyPrompt] = await Promise.all([
    read("apps/server/src/ws.ts"),
    read("apps/server/src/orchestration-v2/ProviderTurnStartService.ts"),
    read("apps/server/src/orchestration-v2/ProviderTurnControlService.ts"),
    read("apps/server/src/lazurio/buddyPrompt.ts"),
  ]);
  // Both client dispatches, a message and a launch, run as the socket's client.
  NodeAssert.equal(
    ws.match(/LazurioMessageClients\.fromClient\(currentSession, originProps\),/g)?.length,
    2,
  );
  // Both turn start and active steering project the message through lazurioProviderProjection.
  for (const [service, projection] of [
    [
      turnStart,
      /yield\* projectProviderText\(\{\n\s+text: providerMessage\.text,\n\s+records: providerMessage\.context\?\.records \?\? \[\],\n\s+message: providerMessage,\n\s+\}\);/,
    ],
    [
      turnControl,
      /yield\* projectProviderText\(\{\n\s+text: message\.text,\n\s+records: message\.context\?\.records \?\? \[\],\n\s+message,\n\s+\}\),/,
    ],
  ]) {
    NodeAssert.match(service, /const projectProviderText = yield\* lazurioProviderProjection;/);
    NodeAssert.match(service, projection);
  }
  NodeAssert.match(
    buddyPrompt,
    /if \(input\.records\.some\(isPageRecord\)\)\s+return buddyProviderText\(input\);/,
  );
  NodeAssert.match(
    buddyPrompt,
    /if \(isDirectUserMessage\(input\.message\) && LEADING_COMMAND\.test\(text\)\) return text;/,
  );
  for (const file of [
    "apps/server/src/ws.ts",
    "apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
    "apps/server/src/orchestration-v2/ProviderTurnControlService.ts",
    "apps/server/src/orchestration-v2/runtimeLayer.ts",
  ])
    NodeAssert.ok(overlayMayChange(file), file);
});

NodeTest.test(
  "a PDF in Buddy's window opens in PDF.js, where the host's sandbox blocks the browser's viewer",
  async () => {
    const frame = await read("apps/web/src/components/files/BrowserDocumentFrame.tsx");
    // One condition beside upstream's own, through a Lazurio function.
    NodeAssert.match(
      frame,
      /import \{ buddyFrameAllowsNativePdf \} from "~\/lazurio\/buddySurfaceFrame";/,
    );
    NodeAssert.match(
      frame,
      /!\(navigator\.platform === "MacIntel" && navigator\.maxTouchPoints > 1\) &&\n\s+buddyFrameAllowsNativePdf\(window\);/,
    );
    NodeAssert.ok(overlayMayChange("apps/web/src/components/files/BrowserDocumentFrame.tsx"));
  },
);

NodeTest.test("the Control Plane is an isolated page of Buddy's thread only", async () => {
  const [service, tool, route, overlay] = await Promise.all(
    [
      "apps/server/src/lazurio/controlPlane.ts",
      "apps/server/src/lazurio/controlPlaneTool.ts",
      "apps/server/src/lazurio/controlPlaneRoute.ts",
      "apps/server/src/lazurio/overlay.ts",
    ].map(read),
  );
  // One record per thread names the current revision; each revision is its own page id, served
  // by the asset route as a sandboxed HTML document, so a revision's URL never shows another's.
  NodeAssert.match(service, /createDeterministicAttachmentId\(threadId, STABLE_KEY\)/);
  NodeAssert.match(
    service,
    /createDeterministicAttachmentId\(threadId, `\$\{STABLE_KEY\}:\$\{revision\}`\)/,
  );
  NodeAssert.match(service, /`\$\{id\}-html`/);
  NodeAssert.match(service, /injectHtmlRenderBootstrap\(input\.html\)/);
  // Never in the timeline, and only Buddy's thread publishes.
  NodeAssert.doesNotMatch(service, /recordHtmlRender/);
  NodeAssert.match(service, /reason: "not-buddys-thread"/);
  // One publish at a time, and a follower reads the record after each notice.
  NodeAssert.match(service, /writing\.withPermits\(1\)/);
  NodeAssert.match(service, /Stream\.mapEffect\(\(\) => read\(threadId\)\)/);
  NodeAssert.match(tool, /McpToolAccess\.actsAsCaller/);
  NodeAssert.match(tool, /McpInvocationContext\.hiddenFromOutsideClients/);
  // The route reads with the scope of upstream's thread subscription; the tool and the route
  // share one store by layer memoization, and so does Buddy's signal, which reads the form.
  NodeAssert.match(
    route,
    /requiredScopeForRpcMethod\(ORCHESTRATION_V2_WS_METHODS\.subscribeThread\)/,
  );
  NodeAssert.equal(overlay.match(/Layer\.provide\(controlPlane\)/g)?.length, 3);
});

NodeTest.test("no way leads from the Control Plane's page into the app", async () => {
  // The page is a sandboxed agent page; the app listens to no message from it, and nothing in the
  // panel or the form treats a page's activation as the person's (review of Lazurio/t3code#270).
  // Answers are only the form's, sent by the person's click on "Potvrdit".
  for (const file of [
    "apps/web/src/lazurio/LazurioControlPlane.tsx",
    "apps/web/src/lazurio/controlPlane.ts",
    "apps/web/src/lazurio/LazurioControlPlaneForm.tsx",
  ])
    NodeAssert.doesNotMatch(
      await read(file),
      /addEventListener\("message"|onmessage|postMessage|userActivation/,
      `${file} must not listen to the page`,
    );
});

NodeTest.test(
  "the Control Plane opens in upstream's file surface as a sandboxed agent page",
  async () => {
    const [store, types, panel, preview, frame, overlay] = await Promise.all(
      [
        "apps/web/src/rightPanelStore.ts",
        "apps/web/src/types.ts",
        "apps/web/src/components/files/FilePreviewPanel.tsx",
        "apps/web/src/components/files/AttachmentFilePreview.tsx",
        "apps/web/src/components/files/BrowserDocumentFrame.tsx",
        "apps/web/src/lazurio/controlPlane.ts",
      ].map(read),
    );
    // The overlay builds the same surface as upstream's attachment surface and updates the panel
    // through the overlay's one store update, automatic when a revision arrives.
    NodeAssert.match(
      store,
      /const attachmentSurface = \(attachment: ChatFileAttachment\): RightPanelSurface => \(\{\n {2}id: `attachment:\$\{attachment\.id\}`,\n {2}kind: "file",\n {2}relativePath: attachment\.name,/,
    );
    NodeAssert.match(
      store,
      /lazurio: \(ref, automatic, update\) =>\n\s+set\(\(state\) =>\n\s+\(automatic \? automaticUpdate : userAction\)\(state, scopedThreadKey\(ref\), update\),/,
    );
    NodeAssert.match(
      overlay,
      /id: controlPlaneSurfaceId\(attachment\.id\),\n {2}kind: "file",\n {2}relativePath: attachment\.name,/,
    );
    NodeAssert.match(
      overlay,
      /const controlPlaneSurfaceId = \(attachmentId: string\) =>\s*`attachment:\$\{attachmentId\}` as const;/,
    );
    // Upstream's file surface renders an HTML attachment marked `htmlRender` as an agent page, in a
    // frame without allow-same-origin.
    NodeAssert.match(types, /readonly htmlRender\?: boolean;/);
    NodeAssert.match(panel, /htmlRender=\{attachment\.htmlRender === true\}/);
    NodeAssert.match(
      preview,
      /kind === "pdf" \|\| kind === "html" \? \(\n\s+<BrowserDocumentFrame/,
    );
    NodeAssert.match(preview, /htmlRender=\{props\.htmlRender === true\}/);
    NodeAssert.match(frame, /sandbox="allow-scripts allow-forms"/);
    NodeAssert.ok(!overlayMayChange("apps/web/src/types.ts"), "types.ts stays upstream's");
    // The one seam in FilePreviewPanel.tsx (C7): a form revision's attachment is drawn by the
    // overlay's form; every other attachment still goes to upstream's preview.
    NodeAssert.ok(overlayMayChange("apps/web/src/components/files/FilePreviewPanel.tsx"));
    NodeAssert.match(
      panel,
      /relativePath &&\s+attachment &&\s+isControlPlaneFormAttachment\(attachment\) \? \(\s+\/\/ Lazurio overlay: the Control Plane form, drawn by the app\.\s+<LazurioControlPlaneForm threadRef=\{threadRef\} \/>\s+\) : relativePath && attachment \? \(\s+<AttachmentFilePreview/,
    );
    // The one seam in AttachmentFilePreview.tsx: a file is authorized once per retry, so a new
    // refresh function (a reconnect, a re-render) neither reloads the open page nor loops.
    NodeAssert.ok(overlayMayChange("apps/web/src/components/files/AttachmentFilePreview.tsx"));
    NodeAssert.match(
      preview,
      /if \(settledFor\.current === remoteKey \|\| authorizing\.current === remoteKey\) return;/,
    );
    NodeAssert.match(
      preview,
      /JSON\.stringify\(\[props\.asset\?\.environmentId \?\? null, resource, revision\]\)/,
    );
  },
);

// Row 32 (retired 2026-12-07): clientPersistenceStorage stays identical to upstream v0.1.14.
NodeTest.test(
  "clientPersistenceStorage stays unchanged from upstream after retiring row 32",
  () => {
    const upstreamSha = /UPSTREAM_SHA: ([0-9a-f]{40})/.exec(ci)?.[1];
    NodeAssert.ok(upstreamSha);
    NodeAssert.doesNotThrow(() =>
      NodeChildProcess.execFileSync("git", [
        "diff",
        "--quiet",
        upstreamSha,
        "--",
        "apps/web/src/clientPersistenceStorage.ts",
        "apps/web/src/clientPersistenceStorage.test.ts",
      ]),
    );
  },
);

// ManagedPolicy schema alignment: pin the exact ManagedPolicyLimits keys so downstream policy
// generators never emit unknown keys; sessionApprovals is the overlay's (row 41).
NodeTest.test(
  "ManagedPolicyLimits exposes the expected v0.1.14 fields and the overlay's sessionApprovals",
  async () => {
    const { ManagedPolicyLimits } = await import("../packages/contracts/src/managedPolicy.ts");
    const keys = Object.keys(ManagedPolicyLimits.fields).sort();
    NodeAssert.deepEqual(keys, [
      "browserCookieImport",
      "clients",
      "connect",
      "maxRuntimeMode",
      "previewTunnel",
      "providers",
      "sessionApprovals",
      "telemetry",
      "updates",
      "webhookTasks",
      "worktreeLayoutCommands",
    ]);
  },
);

NodeTest.test(
  "release index and t3 update keep preview channel published-only even with auth",
  async () => {
    const [releaseIndex, cliUpdate] = await Promise.all([
      read("apps/server/src/cloud/releaseIndex.ts"),
      read("apps/server/src/cli/update.ts"),
    ]);
    NodeAssert.match(releaseIndex, /includeDrafts:\s*options\?\.includeDrafts\s*\?\?\s*false/);
    NodeAssert.doesNotMatch(releaseIndex, /includeDrafts:[^\n]*channel\s*===\s*"preview"/);
    NodeAssert.match(cliUpdate, /includeDrafts:\s*false,/);
    NodeAssert.doesNotMatch(cliUpdate, /includeDrafts:[^\n]*channel\s*===\s*"preview"/);
  },
);

NodeTest.test(
  "T3AppIcon uses the Lazurio brand icon and onboarding omits broken mobile QR",
  async () => {
    const [appIcon, branding, welcome] = await Promise.all([
      read("apps/web/src/components/T3AppIcon.tsx"),
      read("apps/web/src/branding.ts"),
      read("apps/web/src/components/onboarding/WelcomePage.tsx"),
    ]);
    NodeAssert.match(appIcon, /from "\.\.\/lazurio\/brand\/icon-192x192\.png"/);
    NodeAssert.doesNotMatch(appIcon, /assets\/prod\/t3-black-web/);
    NodeAssert.match(branding, /export const MOBILE_APP_URL: string \| null = null;/);
    NodeAssert.match(welcome, /if \(MOBILE_APP_URL === null\) return null;/);
    for (const file of [
      "apps/web/src/components/T3AppIcon.tsx",
      "apps/web/src/components/onboarding/WelcomePage.tsx",
    ])
      NodeAssert.ok(overlayMayChange(file), file);
  },
);

NodeTest.test(
  "EnvironmentBrowserPages.open enforces C20 accountRefusal before opening a window",
  async () => {
    const source = await read("apps/server/src/lazurio/environmentBrowser.ts");
    NodeAssert.match(
      source,
      /const openPage = Effect\.fn\("LazurioEnvironmentBrowser\.openPage"\)[^]*?viewRefusal\(address, url\) !== undefined \|\|\s*accountRefusal\(address, url, ownViewOrigin \?\? answer\.viewOrigin\) !== undefined/,
    );
  },
);

NodeTest.test(
  "upstream translation catalogs stay untouched except the two retired web usage-hub keys, and default client language is system",
  async () => {
    const upstreamSha = /UPSTREAM_SHA: ([0-9a-f]{40})/.exec(ci)?.[1];
    NodeAssert.ok(upstreamSha);
    const upstreamLocales = ["de", "en", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"];
    const mobileTranslationFiles = upstreamLocales.map(
      (locale) => `apps/mobile/src/i18n/translations/${locale}.json`,
    );
    NodeAssert.doesNotThrow(() =>
      NodeChildProcess.execFileSync("git", [
        "diff",
        "--quiet",
        upstreamSha,
        "--",
        ...mobileTranslationFiles,
      ]),
    );
    for (const file of mobileTranslationFiles) {
      NodeAssert.ok(!overlayMayChange(file), `${file} must not be on allowed_upstream_changes`);
    }

    // Decision trace (2026-12-16): web upstream catalogs remove only the two retired keys;
    // every other key and translation must remain byte-for-byte identical to UPSTREAM_SHA.
    const retiredWebKeys = new Set(["e3548407052e9e12", "5adabd515ad931c3"]);
    for (const locale of upstreamLocales) {
      const file = `apps/web/src/i18n/translations/${locale}.json`;
      NodeAssert.ok(overlayMayChange(file), `${file} must be explicitly allowlisted`);
      const upstreamJson = JSON.parse(
        NodeChildProcess.execFileSync("git", ["show", `${upstreamSha}:${file}`], {
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        }),
      );
      const currentJson = JSON.parse(await read(file));
      for (const retiredKey of retiredWebKeys) {
        NodeAssert.ok(
          !(retiredKey in currentJson),
          `${file} must not retain retired key ${retiredKey}`,
        );
        delete upstreamJson[retiredKey];
      }
      NodeAssert.deepEqual(
        currentJson,
        upstreamJson,
        `${file} may differ from upstream only by removing the two retired keys`,
      );
    }
    const csCatalog = JSON.parse(await read("apps/web/src/i18n/translations/cs.json"));
    for (const retiredKey of retiredWebKeys) {
      NodeAssert.ok(
        !(retiredKey in csCatalog),
        `cs.json must not retain retired key ${retiredKey}`,
      );
    }

    const settingsContract = await read("packages/contracts/src/settings.ts");
    NodeAssert.match(
      settingsContract,
      /language: Schema\.String\.pipe\(Schema\.withDecodingDefault\(Effect\.succeed\("system"\)\)\),/,
    );
    NodeAssert.ok(overlayMayChange("packages/contracts/src/settings.ts"));
  },
);

NodeTest.test("native-lease pairing binding stays within existing overlay seams", async () => {
  const [cli, envAuth, sessionStore, nativeLease] = await Promise.all(
    [
      "apps/server/src/lazurio/cli.ts",
      "apps/server/src/auth/EnvironmentAuth.ts",
      "apps/server/src/auth/SessionStore.ts",
      "apps/server/src/lazurio/nativeLease.ts",
    ].map(read),
  );
  NodeAssert.match(cli, /nativeLeaseBinding: true/);
  NodeAssert.match(cli, /nativeLeaseExtend: true/);
  NodeAssert.match(cli, /Flag\.String\("lease-id"\)/);
  NodeAssert.match(cli, /Flag\.String\("session-ttl"\)/);
  NodeAssert.match(cli, /Flag\.String\("session-expires-at"\)/);
  NodeAssert.match(cli, /Command\.make\("lease-extend"/);
  NodeAssert.match(nativeLease, /NATIVE_LEASE_SUBJECT_PREFIX = "lazurio-native-lease:"/);
  NodeAssert.match(nativeLease, /NATIVE_LEASE_MAX_EXTEND_SECONDS = 300/);
  NodeAssert.match(nativeLease, /NATIVE_LEASE_MAX_ABSOLUTE_HORIZON_SECONDS = 24 \* 60 \* 60/);
  NodeAssert.match(envAuth, /parseNativeLeasePairingSubject\(grant\.subject\)/);
  NodeAssert.match(envAuth, /isNativeLeaseSessionSubject/);
  NodeAssert.match(sessionStore, /isNativeLeaseSessionSubject\(claims\.sub\)/);
  NodeAssert.ok(overlayMayChange("apps/server/src/auth/EnvironmentAuth.ts"));
  NodeAssert.ok(overlayMayChange("apps/server/src/auth/SessionStore.ts"));
});

NodeTest.test(
  "remote-only DesktopBridge adapter and Chat web bundle builder stay within overlay seams",
  async () => {
    const [
      bootstrap,
      localApi,
      viteConfig,
      libRuntime,
      connectionRuntime,
      browserVoiceInput,
      remoteBridge,
      hostedEnvironments,
      hostSocket,
      bundleScript,
    ] = await Promise.all(
      [
        "apps/web/src/bootstrap.ts",
        "apps/web/src/localApi.ts",
        "apps/web/vite.config.ts",
        "apps/web/src/lib/runtime.ts",
        "apps/web/src/connection/runtime.ts",
        "apps/web/src/speech/browserVoiceInput.ts",
        "apps/web/src/lazurio/remoteDesktopBridge.ts",
        "apps/web/src/lazurio/hostedEnvironments.ts",
        "apps/web/src/lazurio/hostSocket.ts",
        "scripts/build-lazurio-chat-bundle.mjs",
      ].map(read),
    );
    NodeAssert.match(bootstrap, /installLazurioRemoteDesktopBridge\(\);/);
    NodeAssert.match(bootstrap, /catch \(error: unknown\) \{\s*showBootError\(error\);/);
    NodeAssert.ok(
      bootstrap.indexOf("installLazurioRemoteDesktopBridge();") <
        bootstrap.indexOf('import("./main")'),
      "remote desktop bridge must install before main/env evaluate window.desktopBridge",
    );
    NodeAssert.match(localApi, /close:\s*async \(\) => \{\s*dismissContextMenu\(\);\s*\}/);
    NodeAssert.match(viteConfig, /process\.env\.T3CODE_WEB_BASE/);
    NodeAssert.match(libRuntime, /layerHostSocketConstructor/);
    NodeAssert.match(connectionRuntime, /layerHostedPlatformConnectionSource/);
    NodeAssert.match(connectionRuntime, /directWebSocketHeaders:\s*true/);
    NodeAssert.match(browserVoiceInput, /isLazurioHostedEnvironmentUrl/);
    NodeAssert.match(browserVoiceInput, /openLazurioHostSocket/);
    NodeAssert.match(
      remoteBridge,
      /LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT = "lazurio\.remote-desktop-bridge\.v2"/,
    );
    NodeAssert.match(remoteBridge, /showContextMenuFallback\(items, position, source\)/);
    NodeAssert.match(remoteBridge, /getLocalEnvironmentEnabled:\s*\(\)\s*=>\s*false/);
    NodeAssert.match(remoteBridge, /getLocalEnvironmentBootstraps:\s*\(\)\s*=>\s*\[\]/);
    NodeAssert.match(hostedEnvironments, /LAZURIO_HOSTED_PLACEHOLDER_TOKEN = "lazurio-host"/);
    NodeAssert.match(hostSocket, /parseLazurioHostedEnvironmentUrl/);
    NodeAssert.match(bundleScript, /T3CODE_WEB_BASE:\s*"\.\/"/);
    NodeAssert.match(bundleScript, /BRIDGE_CONTRACT = "lazurio\.remote-desktop-bridge\.v2"/);
    NodeAssert.match(bundleScript, /scripts\/apply-lazurio-brand-assets\.mjs/);
    NodeAssert.match(ci, /node --test scripts\/build-lazurio-chat-bundle\.test\.mjs/);
    for (const file of [
      "apps/web/src/bootstrap.ts",
      "apps/web/src/connection/runtime.ts",
      "apps/web/src/lib/runtime.ts",
      "apps/web/src/localApi.ts",
      "apps/web/src/speech/browserVoiceInput.ts",
      "scripts/build-lazurio-chat-bundle.mjs",
      "scripts/build-lazurio-chat-bundle.test.mjs",
    ]) {
      NodeAssert.ok(overlayMayChange(file), file);
    }
  },
);

NodeTest.test(
  "usage limit sources accept only direct HTTP endpoints across contracts, server, and web",
  async () => {
    const [
      settingsContract,
      usageLimitsContract,
      serverSettings,
      usageLimitSources,
      usageProviderSettings,
      addUsageDialog,
      addUsageLogic,
      settingsSearch,
    ] = await Promise.all(
      [
        "packages/contracts/src/settings.ts",
        "packages/contracts/src/providerUsageLimits.ts",
        "apps/server/src/serverSettings.ts",
        "apps/server/src/usage/UsageLimitSources.ts",
        "apps/web/src/components/settings/UsageProviderSettings.tsx",
        "apps/web/src/components/settings/AddUsageLimitSourceDialog.tsx",
        "apps/web/src/components/settings/AddUsageLimitSourceDialog.logic.ts",
        "apps/web/src/components/settings/settingsSearch.ts",
      ].map(read),
    );

    NodeAssert.match(
      settingsContract,
      /export const UsageLimitSourceConfig = Schema\.Struct\(\{\s*kind: Schema\.Literals\(\["http"\]\),/,
    );
    NodeAssert.match(settingsContract, /const ForwardCompatibleUsageLimitSources =/);
    NodeAssert.match(
      settingsContract,
      /usageLimitSources: ForwardCompatibleUsageLimitSources\.pipe\(/,
    );
    NodeAssert.match(
      usageLimitsContract,
      /export const UsageLimitSourceSnapshot = Schema\.Struct\(\{\s*id: UsageLimitSourceId,\s*kind: Schema\.Literals\(\["http"\]\),/,
    );
    NodeAssert.match(serverSettings, /function stripUnsupportedUsageLimitSources\(/);
    NodeAssert.match(
      serverSettings,
      /usageLimitSources: client\.httpUsageLimitSources \? shaped\.usageLimitSources : \{\},/,
    );
    NodeAssert.match(
      usageLimitSources,
      /Reset credit redemption is not supported for HTTP usage limit sources\./,
    );
    NodeAssert.match(usageProviderSettings, /<T>Add HTTP source<\/T>/);
    NodeAssert.match(addUsageDialog, /kind = "http"/);
    NodeAssert.match(addUsageLogic, /kind: "http" = "http"/);
    NodeAssert.match(
      settingsSearch,
      /msg\("usage sources http quota subscription limits add remove"\)/,
    );
    const upstreamSha = /UPSTREAM_SHA: ([0-9a-f]{40})/.exec(ci)?.[1];
    NodeAssert.ok(upstreamSha);
    const deletedPathBuffers = readDeletedUpstreamPathBuffers(upstreamSha);
    NodeAssert.equal(deletedPathBuffers.length, 5);
    NodeAssert.equal(hashCanonicalPathSet(deletedPathBuffers), allowedUpstreamRemovalsSha256);

    const [agentsDoc, overlayDoc] = await Promise.all(
      ["AGENTS.md", "docs/operations/lazurio-overlay.md"].map(read),
    );
    NodeAssert.doesNotMatch(agentsDoc, /22 upstream translation catalogs/);
    NodeAssert.match(agentsDoc, /11 upstream mobile translation catalogs/);
    NodeAssert.match(agentsDoc, /e3548407052e9e12.*5adabd515ad931c3/);
    NodeAssert.match(agentsDoc, /allowed_upstream_removals_sha256/);
    NodeAssert.doesNotMatch(agentsDoc, /allowed_upstream_removals\b/);
    NodeAssert.doesNotMatch(overlayDoc, /Všech 22 upstreamových překladových/);
    NodeAssert.match(overlayDoc, /Všech 11 upstreamových mobilních překladových/);
    NodeAssert.match(overlayDoc, /e3548407052e9e12.*5adabd515ad931c3/);
    NodeAssert.match(docs, /allowed_upstream_removals_sha256/);
    NodeAssert.doesNotMatch(docs, /allowed_upstream_removals\b/);
  },
);

NodeTest.test(
  "direct AI sign-in, per-provider single active account, and Codex removed-provider recovery stay within overlay seams",
  async () => {
    const files = {
      server: "apps/server/src/server.ts",
      ws: "apps/server/src/ws.ts",
      codexAdapter: "apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts",
      authSection: "apps/web/src/components/settings/ProviderAuthenticationSection.tsx",
      addProvider: "apps/web/src/components/settings/AddProviderInstanceDialog.tsx",
    };
    const source = Object.fromEntries(
      await Promise.all(Object.entries(files).map(async ([key, file]) => [key, await read(file)])),
    );
    const [providerSignInServer, codexFallback, providerSignInWeb] = await Promise.all(
      [
        "apps/server/src/lazurio/providerSignIn.ts",
        "apps/server/src/lazurio/codexResumeFallback.ts",
        "apps/web/src/lazurio/providerSignIn.ts",
      ].map(read),
    );

    // Server: shared direct-AI gate & per-provider single-account enforcement.
    NodeAssert.match(source.server, /LazurioDirectAiPolicy\.layerDirectAiGate/);
    NodeAssert.match(source.ws, /LazurioDirectAiPolicy\.withProviderInstanceSettingsWriteGuard\(/);
    NodeAssert.match(providerSignInServer, /DirectAiPolicy\.checkSingleActiveAiAccountLive\(/);
    NodeAssert.match(
      providerSignInServer,
      /complete: Effect\.fn\("LazurioProviderSignIn\.complete"\)/,
    );
    NodeAssert.match(
      providerSignInServer,
      /respond: Effect\.fn\("LazurioProviderSignIn\.respond"\)/,
    );

    // Codex removed-provider recovery via generic thread/fork fallback.
    NodeAssert.match(source.codexAdapter, /isCodexModelProviderNotConfiguredError\(cause\)/);
    NodeAssert.match(
      source.codexAdapter,
      /forkParamsForRemovedModelProvider\(nativeThreadId, resumeParams\)/,
    );
    NodeAssert.match(codexFallback, /modelProviderNotConfigured/);

    // Web UI seams: no Change account while signed in and per-provider single-account notice.
    NodeAssert.match(source.authSection, /!\(lazurioSignIn !== null && signedIn\)/);
    NodeAssert.match(source.authSection, /<LazurioSingleAccountNotice/);
    NodeAssert.match(source.addProvider, /<LazurioSingleAccountNotice/);
    NodeAssert.match(providerSignInWeb, /export function lazurioSingleAccountStatus\(/);

    for (const file of Object.values(files)) {
      NodeAssert.ok(overlayMayChange(file), file);
    }
  },
);

NodeTest.test(
  "offline selective thread history recovery (#383) stays strictly inside the Lazurio overlay with zero migrations and unchanged capabilities",
  async () => {
    const [historyArchive, historyRecovery, lazurioCli, migrationDoc, overlayDoc] =
      await Promise.all(
        [
          "apps/server/src/lazurio/historyArchive.ts",
          "apps/server/src/lazurio/historyRecovery.ts",
          "apps/server/src/lazurio/cli.ts",
          "docs/user/thread-migration.md",
          "docs/operations/lazurio-overlay.md",
        ].map(read),
      );

    // Zero new upstream files: all implementation lives under apps/server/src/lazurio/.
    for (const file of [
      "apps/server/src/lazurio/historyArchive.ts",
      "apps/server/src/lazurio/historyRecovery.ts",
      "apps/server/src/lazurio/historyRecovery.test.ts",
      "apps/server/src/lazurio/cli.ts",
    ]) {
      NodeAssert.ok(overlayMayChange(file), file);
      NodeAssert.ok(overlayFolder.test(file), `${file} must remain inside the Lazurio overlay`);
    }

    // Exact supported schema profiles and strict excess-property validation.
    NodeAssert.match(historyArchive, /"0\.1\.10-lazurio\.7"/);
    NodeAssert.match(historyArchive, /"0\.1\.14-lazurio\.1"/);
    NodeAssert.match(historyArchive, /onExcessProperty:\s*"error"/);
    NodeAssert.match(historyArchive, /docs\/user\/portable-handoffs\.md/);

    // Exclusive server ownership lock, EventSinkV2 write path, v1_import origin, external crash journal.
    NodeAssert.match(historyRecovery, /ServerOwnership\.holdServerOwnershipLock\(/);
    NodeAssert.match(historyRecovery, /sink\s*\.withProviderBatch\(/);
    NodeAssert.match(historyRecovery, /historyOrigin:\s*"v1_import"/);
    NodeAssert.match(historyRecovery, /activeProviderThreadId:\s*null/);
    NodeAssert.match(historyRecovery, /lazurio-history-restore/);
    NodeAssert.match(historyRecovery, /NodeFS\.linkSync\(/);

    // CLI wires history export|restore|recover without touching capabilities.
    NodeAssert.match(lazurioCli, /Command\.make\("history"\)/);
    NodeAssert.match(lazurioCli, /historyExportCommand/);
    NodeAssert.match(lazurioCli, /historyRestoreCommand/);
    NodeAssert.match(lazurioCli, /historyRecoverCommand/);
    NodeAssert.match(lazurioCli, /nativeLeaseAuthorization:\s*true,\s*\}\)/);

    // Docs state commands, scope, and portable handoff continuation limits.
    NodeAssert.match(migrationDoc, /t3 lazurio history export/);
    NodeAssert.match(migrationDoc, /t3 lazurio history restore/);
    NodeAssert.match(migrationDoc, /t3 lazurio history recover/);
    NodeAssert.match(migrationDoc, /portable-handoffs\.md/);
    NodeAssert.match(overlayDoc, /t3 lazurio history/);
  },
);
