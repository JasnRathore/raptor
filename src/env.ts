/** Read RAPTOR_<name>, falling back to the CODEMODE_<name> spelling that existing setups use. */
export function envVar(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env["RAPTOR_" + name] ?? env["CODEMODE_" + name];
}

/**
 * True while running under the test suite (or any shell that sets RAPTOR_TEST=1
 * / NODE_ENV=test). Automated runs must never talk to claude.ai or load a real
 * account. Set RAPTOR_ALLOW_LIVE=1 to opt out for an intentional live check.
 */
export function isHermeticTest(env: NodeJS.ProcessEnv = process.env): boolean {
  if (envVar(env, "ALLOW_LIVE") === "1") return false;
  return envVar(env, "TEST") === "1" || env.NODE_ENV === "test";
}

/** True for a URL on the local machine (the only host hermetic runs may contact). */
export function isLoopbackUrl(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim().length === 0) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      host === "localhost" ||
      host === "::1" ||
      host === "0:0:0:0:0:0:0:1" ||
      /^127(?:\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return false;
  }
}
