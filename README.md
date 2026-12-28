# Czech for T3 Code: the settled wording

This branch only documents the wording. It is not part of any PR. The merged catalogs are in [Lazurio/t3code@feat/i18n-czech](https://github.com/Lazurio/t3code/tree/feat/i18n-czech).

The default is the wording from [michtesar/t3code@feat/i18n-czech](https://github.com/michtesar/t3code/tree/feat/i18n-czech). The terms below apply to every message, including the ones only one version had.

## Terms

| # | English | Czech | Note |
| --- | --- | --- | --- |
| 1 | theme | motiv |  |
| 2 | sidebar | postranní panel |  |
| 3 | available / unavailable | k dispozici / není k dispozici | *dostupný* in short labels |
| 4 | failed | selhalo | "could not …" stays *nepodařilo se* |
| 5 | review (of a pull request) | review |  |
| 6 | reviewer | recenzent |  |
| 7 | turn | kolo |  |
| 8 | run (noun) | spuštění | *běh* for workflow runs, see below |
| 9 | logs | protokoly |  |
| 10 | endpoint | koncový bod |  |
| 11 | API key | klíč API |  |
| 12 | voice input | diktování |  |
| 13 | host (GitHub, GitLab) | hosting | *hostitel* for a machine |
| 14 | draft (pull request) | koncept |  |
| 15 | capture | snímání, snímek |  |

Also settled: Desktop / desktopová aplikace, Zavřít for Dismiss, správce for admin, `…` instead of `...`, and the infinitive in option descriptions.

## Exceptions

- **Several meanings:** one English label can need different Czech in different places. "Open" is *Otevřít* on a button and *Otevřená* on a list of pull requests. "Left" is *Zbývá* in usage limits, not *Vlevo*. These are listed in [`exceptions.tsv`](./exceptions.tsv).
- **Workflow runs:** these stay *běh*, because a run waits, goes on and can be resumed. *Běh čeká na vás* works, *spuštění čeká na vás* does not.
- **ref:** stays *větev*, as in *Vybrat větev*.

The side-by-side comparison this started from is in [`before/`](./before/README.md).
