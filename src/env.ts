/** Read RAPTOR_<name>, falling back to the CODEMODE_<name> spelling that existing setups use. */
export function envVar(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env["RAPTOR_" + name] ?? env["CODEMODE_" + name];
}
