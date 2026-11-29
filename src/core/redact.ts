/**
 * Last line of defence against printing secrets: every secret the CLI
 * learns (from .env or while generating them) is registered here, and all
 * error text, task details and log excerpts pass through {@link redact}
 * before they reach the terminal. Output the user explicitly asked for
 * (`config get --reveal`, the one-time credentials screen) bypasses it.
 */

export const MASK = '••••••••';

/** Values shorter than this are too likely to appear by accident (e.g. "true", "koonj"). */
const MIN_LENGTH = 8;

const secrets = new Set<string>();

/** .env keys whose values are sensitive, whether or not the CLI generated them. */
export function isSensitiveKey(key: string): boolean {
  return /PASSWORD|SECRET|AUTHORIZATION|TOKEN|PRIVATE|CREDENTIAL|_KEYS$/.test(key);
}

export function registerSecret(value: string | undefined): void {
  if (value === undefined || value.length < MIN_LENGTH) return;
  secrets.add(value);
  // `Basic <base64>` headers: also catch the encoded part on its own.
  const basic = value.match(/^Basic\s+(\S+)$/);
  if (basic?.[1]) secrets.add(basic[1]);
}

/** Registers the sensitive values of an .env. */
export function registerEnvSecrets(env: Record<string, string>): void {
  for (const [key, value] of Object.entries(env)) if (isSensitiveKey(key)) registerSecret(value);
}

export function redact(text: string): string {
  let result = text;
  // Longest first, so a secret that contains another is masked whole.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (result.includes(secret)) result = result.split(secret).join(MASK);
  }
  return result;
}

/** For tests. */
export function clearSecrets(): void {
  secrets.clear();
}
