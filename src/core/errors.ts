export interface KoonjErrorOptions extends ErrorOptions {
  /** Supporting lines shown under the message, e.g. the last log lines of a failing service. */
  details?: readonly string[];
}

/**
 * An error the CLI can show to the user as-is: a plain message, an optional
 * hint telling them what to do about it, and optional supporting detail.
 */
export class KoonjError extends Error {
  override readonly name: string = 'KoonjError';
  readonly hint: string | undefined;
  readonly details: readonly string[];

  constructor(message: string, hint?: string, options: KoonjErrorOptions = {}) {
    super(message, options);
    this.hint = hint;
    this.details = options.details ?? [];
  }
}
