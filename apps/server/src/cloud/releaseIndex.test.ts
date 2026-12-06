import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  checkServerUpdate,
  resolveNewestReleaseVersion,
  watchAvailableServerUpdate,
} from "./releaseIndex.ts";

type Release = { tag_name: string; draft?: boolean };

// Serves GitHub's list-releases response per repository, one array per page
// (a bare array is page 1), and records every URL asked for.
const releaseIndexClient = (
  index: Record<string, ReadonlyArray<Release> | ReadonlyArray<ReadonlyArray<Release>>>,
  requested: string[] = [],
) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      requested.push(request.url);
      const url = new URL(request.url);
      const repository = /^\/repos\/([^/]+\/[^/]+)\/releases$/.exec(url.pathname)?.[1] ?? "";
      const entries = index[repository] ?? [];
      const pages = (Array.isArray(entries[0]) ? entries : [entries]) as ReadonlyArray<
        ReadonlyArray<Release>
      >;
      const releases = pages[Number(url.searchParams.get("page")) - 1] ?? [];
      return HttpClientResponse.fromWeb(request, Response.json(releases));
    }),
  );

const acmeReleases = {
  "acme/t3code": [
    { tag_name: "v0.0.42-acme.1" },
    { tag_name: "v0.0.42-acme.3", draft: true },
    { tag_name: "v0.0.42-acme.2" },
    { tag_name: "v0.0.41-acme.7" },
  ],
};

const withEnv = (env: Record<string, string>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("lists releases from the configured repository", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const version = yield* resolveNewestReleaseVersion("stable", "acme/t3code").pipe(
      Effect.provideService(HttpClient.HttpClient, releaseIndexClient(acmeReleases, requested)),
    );
    expect(version).toBe("0.0.42-acme.2");
    expect(requested).toEqual([
      "https://api.github.com/repos/acme/t3code/releases?per_page=100&page=1",
    ]);

    const error = yield* resolveNewestReleaseVersion("nightly", "acme/t3code").pipe(
      Effect.provideService(HttpClient.HttpClient, releaseIndexClient(acmeReleases)),
      Effect.flip,
    );
    expect(error.message).toBe("No published nightly release was found in acme/t3code.");
  }),
);

it.effect.each([
  { environment: { GH_TOKEN: " gh-token ", GITHUB_TOKEN: "github-token" }, token: "gh-token" },
  { environment: { GH_TOKEN: "  ", GITHUB_TOKEN: " github-token " }, token: "github-token" },
  { environment: { GITHUB_TOKEN: "github-token" }, token: "github-token" },
  { environment: { GH_TOKEN: "  ", GITHUB_TOKEN: "  " }, token: undefined },
  { environment: {}, token: undefined },
])("selects release authentication from $environment", ({ environment, token }) =>
  Effect.gen(function* () {
    const authorizations: Array<string | undefined> = [];
    const httpClient = HttpClient.make((request) => {
      authorizations.push(request.headers.authorization);
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json([{ tag_name: "v1.2.3" }])),
      );
    });
    const version = yield* resolveNewestReleaseVersion("stable").pipe(
      Effect.provideService(HostProcess.Environment, environment),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    expect(version).toBe("1.2.3");
    expect(authorizations).toEqual([token === undefined ? undefined : `Bearer ${token}`]);
  }),
);

it.effect("skips draft preview releases even when authenticated with a GitHub token", () =>
  Effect.gen(function* () {
    const previewReleases = {
      "acme/t3code": [
        { tag_name: "v0.0.43-preview.20261207.2", draft: true },
        { tag_name: "v0.0.43-preview.20261207.1" },
      ],
    };
    const fromEnv = yield* resolveNewestReleaseVersion("preview", "acme/t3code").pipe(
      Effect.provideService(HostProcess.Environment, { GH_TOKEN: "gh-token" }),
      Effect.provideService(HttpClient.HttpClient, releaseIndexClient(previewReleases)),
    );
    expect(fromEnv).toBe("0.0.43-preview.20261207.1");

    const fromOption = yield* resolveNewestReleaseVersion("preview", "acme/t3code", {
      githubToken: "explicit-token",
    }).pipe(Effect.provideService(HttpClient.HttpClient, releaseIndexClient(previewReleases)));
    expect(fromOption).toBe("0.0.43-preview.20261207.1");

    const draftOnly = yield* resolveNewestReleaseVersion("preview", "acme/t3code", {
      githubToken: "explicit-token",
    }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        releaseIndexClient({
          "acme/t3code": [{ tag_name: "v0.0.43-preview.20261207.2", draft: true }],
        }),
      ),
      Effect.flip,
    );
    expect(draftOnly.message).toBe("No published preview release was found in acme/t3code.");
  }),
);

it.effect("compares versions across every page, not just the first hit", () =>
  Effect.gen(function* () {
    // A full first page (.1 plus 99 nightlies) and the higher .2 on page 2,
    // published earlier: publish order is not version order.
    const pageOne = [
      { tag_name: "v0.0.42-acme.1" },
      ...Array.from({ length: 99 }, (_, run) => ({
        tag_name: `v0.0.43-nightly.20260901.${run + 1}`,
      })),
    ];
    const requested: string[] = [];
    const client = releaseIndexClient(
      { "acme/t3code": [pageOne, [{ tag_name: "v0.0.42-acme.2" }]] },
      requested,
    );
    expect(
      yield* resolveNewestReleaseVersion("stable", "acme/t3code").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      ),
    ).toBe("0.0.42-acme.2");
    // Page 2 is short, so it is the last page asked for.
    expect(requested).toHaveLength(2);
    expect(
      yield* checkServerUpdate("0.0.42-acme.1", "acme/t3code").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      ),
    ).toBe("0.0.42-acme.2");
  }),
);

it.effect("skips a tag the launcher would refuse as not exact SemVer", () =>
  Effect.gen(function* () {
    const client = releaseIndexClient({
      "acme/t3code": [{ tag_name: "v0.0.43-acme.01" }, { tag_name: "v0.0.42-acme.2" }],
    });
    expect(
      yield* checkServerUpdate("0.0.42-acme.1", "acme/t3code").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      ),
    ).toBe("0.0.42-acme.2");
  }),
);

it.effect("offers only a release newer than the running version", () =>
  Effect.gen(function* () {
    const check = (currentVersion: string) =>
      checkServerUpdate(currentVersion, "acme/t3code").pipe(
        Effect.provideService(HttpClient.HttpClient, releaseIndexClient(acmeReleases)),
      );
    expect(yield* check("0.0.42-acme.1")).toBe("0.0.42-acme.2");
    expect(yield* check("0.0.41")).toBe("0.0.42-acme.2");
    expect(yield* check("0.0.42-acme.2")).toBeUndefined();
    // A stable release outranks its prereleases, so nothing here is newer.
    expect(yield* check("0.0.42")).toBeUndefined();
  }),
);

it.effect("a managed server advertises the newer release on its channel", () =>
  Effect.gen(function* () {
    const available = yield* watchAvailableServerUpdate({
      managed: true,
      currentVersion: "0.0.42-acme.1",
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, releaseIndexClient(acmeReleases)),
      withEnv({ T3CODE_RELEASE_REPOSITORY: "acme/t3code" }),
    );
    const version = yield* SubscriptionRef.changes(available).pipe(
      Stream.filter((value) => value !== undefined),
      Stream.runHead,
    );
    expect(version._tag === "Some" ? version.value : undefined).toBe("0.0.42-acme.2");
  }),
);

// The check runs forked, so each case lets it run before counting what it asked for. The managed
// stable server shows that the count sees a check.
it.effect.each([
  {
    name: "a managed stable server checks",
    managed: true,
    currentVersion: "0.0.1",
    env: {},
    checks: 1,
  },
  { name: "an unmanaged server never checks", managed: false, currentVersion: "0.0.1", env: {} },
  {
    name: "a server with the check turned off never checks",
    managed: true,
    currentVersion: "0.0.1",
    env: { T3CODE_UPDATE_CHECK_ENABLED: "false" },
  },
  {
    name: "a preview build never checks",
    managed: true,
    currentVersion: "0.0.1-preview.20260911.4",
    env: {},
  },
  {
    name: "an unmanaged server with a malformed check flag never checks",
    managed: false,
    currentVersion: "0.0.1",
    env: { T3CODE_UPDATE_CHECK_ENABLED: "maybe" },
  },
  {
    name: "a preview build with a malformed check flag never checks",
    managed: true,
    currentVersion: "0.0.1-preview.20260911.4",
    env: { T3CODE_UPDATE_CHECK_ENABLED: "maybe" },
  },
])("$name", ({ managed, currentVersion, env, checks = 0 }) =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const available = yield* watchAvailableServerUpdate({ managed, currentVersion }).pipe(
      Effect.provideService(HttpClient.HttpClient, releaseIndexClient({}, requested)),
      withEnv(env),
    );
    yield* TestClock.adjust("1 second");
    expect(requested).toHaveLength(checks);
    expect(yield* SubscriptionRef.get(available)).toBeUndefined();
  }),
);
