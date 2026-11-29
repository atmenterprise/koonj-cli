import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { KoonjConfigSchema } from '../config/schema.js';
import { KoonjError } from '../errors.js';
import { isNodeError, writeFileAtomic } from '../fs.js';

export const STATE_SCHEMA_VERSION = 1;

export const StateSchema = z.object({
  schemaVersion: z.literal(STATE_SCHEMA_VERSION),
  /** Release currently deployed in deployment/. */
  version: z.string().min(1),
  installedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  config: KoonjConfigSchema,
});

export type KoonjState = z.output<typeof StateSchema>;
export type KoonjStateInput = z.input<typeof StateSchema>;

/** The saved install state, or null when Koonj has not been installed here. */
export async function readState(file: string): Promise<KoonjState | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new KoonjError(`${file} is not valid JSON.`, 'Fix or remove the file, then run the command again.', { cause: error });
  }
  const result = StateSchema.safeParse(json);
  if (!result.success) {
    throw new KoonjError(`${file} is invalid:\n${z.prettifyError(result.error)}`, 'Fix or remove the file, then run the command again.');
  }
  return result.data;
}

export async function writeState(file: string, state: KoonjStateInput): Promise<KoonjState> {
  const parsed = StateSchema.parse(state);
  await writeFileAtomic(file, `${JSON.stringify(parsed, null, 2)}\n`);
  return parsed;
}
