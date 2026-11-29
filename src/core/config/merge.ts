import { applyEnv, envToRecord, type EnvDocument } from './envfile.js';

export interface EnvMerge {
  /** The new release's template with the user's values carried over. */
  doc: EnvDocument;
  /** Keys whose customised value was kept although the new release changed the default. */
  keptCustomised: string[];
  /** Keys new in this release. */
  added: string[];
  /** Customised keys the new release no longer has; kept at the end of the file. */
  obsolete: string[];
}

/**
 * Three-way merge of a deployment .env across an upgrade:
 *
 * - base:   the old release's .env.example (what the user started from)
 * - ours:   the deployment's current .env
 * - theirs: the new release's .env.example
 *
 * A value the user changed (ours ≠ base) wins. A value they left at the old
 * default follows the new default. The result keeps the new template's
 * layout and comments.
 */
export function mergeEnv(base: Record<string, string>, ours: EnvDocument, theirs: EnvDocument): EnvMerge {
  const current = envToRecord(ours);
  const incoming = envToRecord(theirs);
  const values: Record<string, string> = {};
  const keptCustomised: string[] = [];
  const added: string[] = [];
  const obsolete: string[] = [];

  for (const [key, theirValue] of Object.entries(incoming)) {
    if (!(key in current)) {
      if (!(key in base)) added.push(key);
      continue;
    }
    const ourValue = current[key] ?? '';
    const customised = !(key in base) || ourValue !== base[key];
    if (customised) {
      values[key] = ourValue;
      if (key in base && theirValue !== base[key] && ourValue !== theirValue) keptCustomised.push(key);
    }
  }

  for (const [key, ourValue] of Object.entries(current)) {
    if (key in incoming) continue;
    const customised = !(key in base) || ourValue !== base[key];
    if (!customised) continue;
    values[key] = ourValue;
    if (key in base) obsolete.push(key);
  }

  return { doc: applyEnv(theirs, values), keptCustomised, added, obsolete };
}
