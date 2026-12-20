# Lazurio Chat

**Lazurio Chat** is the web client and server for Lazurio Environments. This repository hosts
**Lazurio Chat (Alpha)**, an
**unofficial fork based on the [T3 Code](https://github.com/pingdotgg/t3code) source code**,
maintained by [Lazurio](https://github.com/Lazurio).

> **Unofficial fork notice:** This project is **not** an official T3 Code release and is not
> affiliated with, endorsed by, or maintained by T3 Tools, Inc. All T3 Code names, wordmarks,
> logos, and icons have been removed and replaced with Lazurio branding. Report problems with
> Lazurio Chat here, not to the T3 Code team (see [Reporting issues](#reporting-issues)).

`Lazurio/t3code` keeps its name and release history. The planned **Lazurio Chat (Beta)** would
start separately in `Lazurio/lazurio-chat` from a verified stable T3 Code release with upstream
history. The existing desktop [Lazurio App (Alpha)](https://github.com/Lazurio/lazurio-app)
is intended to open either distribution without a reinstall.
People see the name **Lazurio Chat** in either case. See the
[distribution decision](https://github.com/Lazurio/LazurioPlatform/blob/e0145ef8e836011c7a9253d922a75a4867b949ed/docs/decision-register.md#L889-L898).

## How it differs from upstream T3 Code

### The browser works differently

This is the biggest difference.

In upstream T3 Code, the desktop app has its own preview browser, and the server runs a headless
browser of its own for the web and mobile apps, in fresh contexts without your sign-ins.

In Lazurio Chat's web client, the browser is the **Environment browser**: one Chromium with one
persistent profile that runs on the Lazurio Environment itself. Every app, chat and agent of the
Environment shares it, and its sign-ins with it. On a Lazurio Environment the server's own browser
never starts, so the Environment browser is the web client's only browser.

- The right panel shows a thread's tabs in that browser. Each one is a live view of a remote tab,
  which keeps running when you close the page. Every device shows the same tabs of a thread.
- A thread's agents work in their own window of that browser, through the `agent-browser` CLI or
  the server's browser tools (`preview_open`, `preview_snapshot`, `preview_click` and the rest).
  You can watch them and work in the same tab at the same time, for example to sign in or to solve
  a CAPTCHA. Nothing is handed over.
- "+" opens a New tab page with an address bar, Chat tools and an overview of the Environment's open
  tabs.
- Closing a tab lets go of it for this thread, with an undo. The remote tab stays open while an
  agent works in it or another place holds it. Archiving or deleting a thread lets go of its tabs.
- A link to a tab of another Lazurio Environment opens as a marked tab of that Environment.

### The Lazurio Folder project and Buddy's workspace

On a Lazurio Environment, Lazurio Chat starts in the Environment's Lazurio Folder
(`T3CODE_LAZURIO_FOLDER`). The server creates or adopts the Folder as a project when it starts, new
chats start in it, and earlier conversations stay as history. The model the Environment recommends
is the Lazurio project's default model (Settings → General, with the Lazurio project selected); a
model you choose there stays yours.

On a Personal Environment, `T3CODE_LAZURIO_BUDDY_FOLDER` adds Buddy's unlisted project inside the
same server and database, rendered in Buddy's bubble (`T3CODE_LAZURIO_BUDDY_ORIGIN`) with the
Control Plane right panel and acting-sender attribution.

### Unidirectional Environment peer links

When an Environment's handover configures `T3CODE_LAZURIO_HANDOVER`, peer linking follows a strict
unidirectional hierarchy: **Personal → Work → Team**. A Personal Environment refuses all incoming
peer-link requests, a Team Environment refuses all outgoing peer links, and link-back / link-through
offers are suppressed.

### Other changes

- **Lazurio branding and theme.** The web client is named **Lazurio Chat** and carries Lazurio's
  own symbol and icons. On a Lazurio Environment, the standard light theme maps the Lazurio design
  system's colours, font and radii from tokens declared by the Environment's shell; a theme you
  pick and dark mode keep their own palettes.
- **Lazurio shell.** The Environment rail, the app switcher at the top of the sidebar and Buddy
  load at runtime from the Environment. Outside Lazurio, nothing extra renders.
- **Prepared prompts.** Lazurio can open Lazurio Chat with a prepared prompt in a new thread's
  message box. It is never sent on its own.
- **Signing in to AI providers.** On a Lazurio Environment, Codex and Claude sign in with their own
  CLIs from the Environment's Getting started page so credentials stay shared with the terminal and
  agents; the built-in ChatGPT sign-in button is hidden. Antigravity uses upstream `Settings →
  Providers` sign-in directly.
- **Pairing.** A Lazurio Environment pairs your browser itself over HTTPS (`/.lazurio/chat/pairing`)
  without a manual pairing token and keeps you on the page you opened. **Settings → Connections**
  shows authorized clients. A pairing link alone cannot authorize an
  [upstream desktop or mobile client](../docs/operations/lazurio-fork-release.md#desktop-a-mobil-proti-serveru-z-forku).
  Environment pairing never grants `relay:write` or `relay:configure`.
- **Hosting behind a reverse proxy.** `T3CODE_EXTERNAL_ORIGIN` serves Lazurio Chat at the root of
  its own HTTPS hostname with a Secure session cookie, and `T3CODE_CLIENT_SESSION_TTL` sets how
  long a paired browser stays signed in.
- **Updates from this repository.** By default, the server, `t3 update` and the install scripts
  use `Lazurio/t3code`. The Update button offers stable releases. After the update, the `t3`
  command follows the version the server runs. `T3CODE_RELEASE_REPOSITORY` overrides the source.
  Never switch distributions based on a version number.

Apart from the branding and the default release repository, each overlay feature stays off until
its setting is present or the page runs on a Lazurio Environment.

## Tracking upstream

`main` is an exact upstream stable release tag with the Lazurio overlay commits on top, and nothing
else. When upstream publishes a new stable release, a daily check opens an issue in this repository
that tracks the move: the overlay is rebuilt on the new release, one commit per change, and every
change upstream now covers is dropped.

## Releases

For Alpha, use [this repository's releases](https://github.com/Lazurio/t3code/releases) and the
[Alpha release runbook](../docs/operations/lazurio-fork-release.md). The upstream T3 Code
installation and release guides cover a different distribution. Alpha has two channels.

- **Stable:** `X.Y.Z-lazurio.N`, tagged `vX.Y.Z-lazurio.N`. `X.Y.Z` is the upstream source release
  it is built on, and `N` counts the releases on that base.
- **Preview:** `X.Y.Z-preview.YYYYMMDD.N`. A preview is a canary: it is never offered as an
  update, and you install one on purpose with `t3 update <version>`.

Each release has CLI archives for `linux-x64` and `darwin-arm64`, a `SHA256SUMS` file, build
provenance attestations and an OCI container image.

## Reporting issues

Report problems with Lazurio Chat in this repository's issues, especially anything about the
Environment browser, the Lazurio Folder, unidirectional peer links, or the other changes above.
Please do not report them to the T3 Code team. If a problem also happens in upstream T3 Code, report
it upstream too.

Report security problems privately: on this repository's **Security** tab, choose **Report a
vulnerability**.

## Attribution and license

Lazurio Chat is an unofficial fork based on the [T3 Code](https://github.com/pingdotgg/t3code)
source code (copyright T3 Tools, Inc. and contributors). It is not affiliated with, endorsed by, or
maintained by T3 Tools, Inc.

The source code in this repository is licensed under the [MIT License](../LICENSE). Lazurio's own
brand assets (the Lazurio symbol, web icons, and Buddy's character) are not covered by the MIT
License; see [`apps/web/src/lazurio/brand/README.md`](../apps/web/src/lazurio/brand/README.md).
