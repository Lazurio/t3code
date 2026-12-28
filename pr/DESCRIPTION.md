## Problem

T3 Code has no Czech. It is not in the language picker, and "System default" falls back to English on a device set to Czech. Requested in #39911.

## Change

Adds `cs` to the existing GT setup, the same way #41463 added Polish. No component, English text or localization architecture changes.

- Complete catalogs: web 11,921 messages, mobile 7,173, desktop 178, plus the marketing site.
- `cs` in the three `gt.config.json` files, and "Čeština" in `packages/client-runtime/src/locales.ts`.
- Czech plural rules for Hermes in both mobile clients.

22,284 of the 22,395 added lines are catalogs. The rest is 11 small source and config edits and `apps/marketing/src/i18n/cs.ts`.

Wording: this merges two independent translations, by @michtesar and @immakermatty, with a shared [glossary](https://github.com/Lazurio/t3code/blob/i18n-czech-comparison/README.md). Terms Czech developers use in English (pull request, commit, checkout, worktree) stay in English.

## Scope

A new language is a feature, so this follows the request in #39911. <!-- link the maintainer's reply here -->

## Verification

Web app at 1360 px with the replay provider, Czech chosen in Settings → General → Language:

- Opened all 22 settings pages, a finished chat and a question. A script looked for cut-off labels and leftover English on each. The English that remains is replay content.
- Before the last sync with `main`, also opened pull requests, issues, usage and two settings pages at 390 px, and `/cs` and `/cs/download` on the marketing site.

`i18n:check` and `check:changed` pass. A separate script compared every Czech message with its English source: variables, tags and plural branches match.

Not checked: Czech in a running iOS or Android build and in the Electron shell.

| Before | After |
| --- | --- |
| *(before-settings-en.png)* | *(after-settings-cs.png)* |

*(picker.png, chat.png, question.png)*

## Models

@immakermatty's translation: Claude Opus 5.6 in Claude Code, reviewed by GPT-6.3 Astra. @michtesar's translation: <!-- your model, or "none" -->
