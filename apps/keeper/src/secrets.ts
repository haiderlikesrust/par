/**
 * The settings that are keys. They are never stored in the config and never
 * left in the environment. JUPITER_API_KEY only raises a rate limit and can
 * move nothing, and is still handled like the two that can.
 */
export const SECRET_NAMES = ['PAYOUT_PRIVATE_KEY', 'COLLECTOR_PRIVATE_KEY', 'JUPITER_API_KEY'] as const;

export type Secrets = Partial<Record<(typeof SECRET_NAMES)[number], string>>;

/**
 * Takes the keys out of the environment, once, and returns them on their own.
 *
 * Each key is read by the one object that uses it, and that reader removes
 * it from wherever it read it. That is right for a keeper that starts once.
 * But a keeper that starts during an update has to wait for the old one to
 * let go of the database and then try again, and every try needs the keys.
 * So the process holds them here and gives each try its own copy
 * (`forOneStart`), which the readers are free to empty.
 */
export function takeSecrets(env: NodeJS.ProcessEnv): Secrets {
  const out: Secrets = {};
  for (const name of SECRET_NAMES) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
    delete env[name];
  }
  return out;
}

/** A copy for one attempt at starting. Whoever reads a key from it removes it from this copy only. */
export function forOneStart(secrets: Secrets): NodeJS.ProcessEnv {
  return { ...secrets };
}
