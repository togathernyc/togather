/**
 * Guard for the daily score refresh crons.
 *
 * Dev/staging deployments skip the daily score refresh crons to save Convex DB
 * I/O; production and unset (tests/local) still run.
 *
 * Only a URL whose hostname is exactly `<PRODUCTION_DEPLOYMENT_NAME>.convex.cloud`
 * counts as production. Matching is exact (no substring checks) so lookalike
 * names or hosts are treated as non-production and skipped.
 */

export const PRODUCTION_DEPLOYMENT_NAME = "artful-echidna-883";

const CONVEX_CLOUD_HOST = /^([a-z0-9-]+)\.convex\.cloud$/i;

export function shouldSkipScoreRefresh(
  cloudUrl: string | undefined = process.env.CONVEX_CLOUD_URL
): boolean {
  if (cloudUrl === undefined || cloudUrl.trim() === "") return false;

  let hostname: string;
  try {
    hostname = new URL(cloudUrl.trim()).hostname;
  } catch {
    return true;
  }

  const match = CONVEX_CLOUD_HOST.exec(hostname);
  if (!match) return true;
  return match[1].toLowerCase() !== PRODUCTION_DEPLOYMENT_NAME;
}
