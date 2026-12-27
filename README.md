# Czech for T3 Code: comparing the two versions

This branch only helps to settle the wording. It is not part of any PR.

- `lazurio`: [Lazurio/t3code@feat/i18n-czech](https://github.com/Lazurio/t3code/tree/feat/i18n-czech), complete for `main` on December 27, 2026.
- `michtesar`: [michtesar/t3code@feat/i18n-czech](https://github.com/michtesar/t3code/tree/feat/i18n-czech), last synced on November 20, 2026.

## 1. Terms to choose

These differ in most places, so one choice settles many messages. The last column is how many messages in the full catalogs contain the English word. It is an upper bound, because some of them use the word in another sense.

| # | English | michtesar | lazurio | Messages |
| --- | --- | --- | --- | --- |
| 1 | theme | motiv | téma | 127 |
| 2 | sidebar | postranní panel | boční panel | 59 |
| 3 | available / unavailable | dostupný / není dostupný | k dispozici / není k dispozici | 455 |
| 4 | failed | selhalo | nezdařilo se | 653 |
| 5 | review (of a pull request) | revize, kontrola | review | 117 |
| 6 | reviewer | kontrolor | recenzent | 16 |
| 7 | turn | kolo | tah | 110 |
| 8 | run (noun) | spuštění | běh | 282 |
| 9 | logs | logy | protokoly, záznamy | 34 |
| 10 | endpoint | endpoint | koncový bod | 45 |
| 11 | API key | API klíč | klíč API | 64 |
| 12 | voice input | hlasový vstup | diktování | 28 |
| 13 | host (GitHub, GitLab) | hostitel | hosting | 350 |
| 14 | draft (pull request) | koncept | návrh | 120 |
| 15 | capture | zachycení | snímání, snímek | 64 |

## 2. Everything else

The same English with different Czech, side by side:

- [`differences-mobile-and-desktop-only.tsv`](./differences-mobile-and-desktop-only.tsv): 900 rows
- [`differences-web-1.tsv`](./differences-web-1.tsv): 1,547 rows
- [`differences-web-2.tsv`](./differences-web-2.tsv): 2,079 rows

A `{name}` is a variable, `<1>…</1>` is an element such as bold text or a link, and `{count: one: … | few: …}` are plural forms.
