/**
 * An error the CLI can show to the user as-is: a plain message plus an
 * optional hint telling them what to do about it.
 */
export class KoonjError extends Error {
  override readonly name = 'KoonjError';
  readonly hint: string | undefined;

  constructor(message: string, hint?: string, options?: ErrorOptions) {
    super(message, options);
    this.hint = hint;
  }
}
