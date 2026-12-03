/**
 * Score refresh guard tests.
 *
 * The daily score refresh crons are expensive in Convex DB I/O, so only the
 * production deployment (and unset/local/test environments) should run them.
 * These tests pin down the exact-match rule so lookalike URLs can't pass as prod.
 *
 * Run with: cd apps/convex && pnpm test __tests__/score-refresh-guard.test.ts
 */

import { afterEach, describe, expect, test, vi } from "vitest";
import { shouldSkipScoreRefresh } from "../lib/scoreRefreshGuard";

describe("shouldSkipScoreRefresh", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each([
    "https://hushed-lemur-239.convex.cloud",
    "https://good-duck-511.convex.cloud",
  ])("skips dev/staging deployment %s", (url) => {
    expect(shouldSkipScoreRefresh(url)).toBe(true);
  });

  test.each([
    "https://artful-echidna-883.convex.cloud",
    "https://artful-echidna-883.convex.cloud/",
    "https://ARTFUL-ECHIDNA-883.CONVEX.CLOUD",
  ])("runs on production %s", (url) => {
    expect(shouldSkipScoreRefresh(url)).toBe(false);
  });

  test.each([undefined, "", "  "])("runs when unset (%j)", (url) => {
    // Passing `undefined` falls through to the env default, so pin it empty
    // to keep this case independent of the machine running the tests.
    vi.stubEnv("CONVEX_CLOUD_URL", "");
    expect(shouldSkipScoreRefresh(url)).toBe(false);
  });

  test.each([
    "https://artful-echidna-8830.convex.cloud",
    "https://evil-artful-echidna-883.convex.cloud",
    "https://artful-echidna-883.convex.cloud.evil.com",
    "https://evil.com/artful-echidna-883.convex.cloud",
    "artful-echidna-883",
    "not a url",
  ])("skips lookalike or invalid value %s", (url) => {
    expect(shouldSkipScoreRefresh(url)).toBe(true);
  });

  test("defaults to process.env.CONVEX_CLOUD_URL", () => {
    vi.stubEnv("CONVEX_CLOUD_URL", "https://hushed-lemur-239.convex.cloud");
    expect(shouldSkipScoreRefresh()).toBe(true);

    vi.stubEnv("CONVEX_CLOUD_URL", "https://artful-echidna-883.convex.cloud");
    expect(shouldSkipScoreRefresh()).toBe(false);
  });
});
