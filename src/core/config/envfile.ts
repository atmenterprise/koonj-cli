/**
 * Reads and writes Docker Compose .env files while keeping their layout:
 * comments, blank lines, key order and inline `# REQUIRED` notes survive
 * a round trip, so the generated .env still reads like .env.example.
 *
 * Quoting follows Compose's dotenv rules: unquoted and double-quoted values
 * are interpolated (`${VAR}`), single-quoted values are taken literally.
 */

export type EnvLine =
  | { kind: 'entry'; key: string; value: string; /** Text after the value, e.g. `   # REQUIRED`. */ trailing: string; raw: string }
  | { kind: 'other'; raw: string };

export interface EnvDocument {
  lines: EnvLine[];
}

const ENTRY = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;
const SAFE_UNQUOTED = /^[A-Za-z0-9_./:@%+,=-]*$/;

/** Splits the text after `=` into the value and whatever follows it. */
function parseValue(rest: string): { value: string; trailing: string } {
  const leading = rest.match(/^\s*/)?.[0] ?? '';
  const body = rest.slice(leading.length);
  const quote = body[0];

  if (quote === "'") {
    const end = body.indexOf("'", 1);
    if (end !== -1) return { value: body.slice(1, end), trailing: body.slice(end + 1) };
  }

  if (quote === '"') {
    let value = '';
    for (let i = 1; i < body.length; i++) {
      const char = body[i];
      if (char === '\\' && i + 1 < body.length) {
        const next = body[++i];
        value += next === 'n' ? '\n' : next === 't' ? '\t' : next;
      } else if (char === '"') {
        return { value, trailing: body.slice(i + 1) };
      } else {
        value += char;
      }
    }
  }

  // Unquoted: a comment starts at whitespace followed by '#'.
  const comment = body.search(/\s+#/);
  const valuePart = comment === -1 ? body : body.slice(0, comment);
  const value = valuePart.trimEnd();
  return { value, trailing: body.slice(value.length) };
}

export function parseEnv(text: string): EnvDocument {
  const lines: EnvLine[] = text
    .replace(/\r\n/g, '\n')
    .replace(/\n$/, '')
    .split('\n')
    .map((raw): EnvLine => {
      const match = raw.match(ENTRY);
      if (!match || raw.trimStart().startsWith('#')) return { kind: 'other', raw };
      const [, key = '', rest = ''] = match;
      return { kind: 'entry', key, ...parseValue(rest), raw };
    });
  return { lines: text === '' ? [] : lines };
}

/** Key → value. When a key appears more than once, the last one wins, as in Compose. */
export function envToRecord(doc: EnvDocument): Record<string, string> {
  const record: Record<string, string> = {};
  for (const line of doc.lines) if (line.kind === 'entry') record[line.key] = line.value;
  return record;
}

/** Quotes a value so Compose reads it back exactly, with no interpolation. */
export function formatValue(value: string): string {
  if (SAFE_UNQUOTED.test(value)) return value;
  if (/[\n\r]/.test(value)) throw new Error('.env values cannot contain line breaks');
  if (!value.includes("'")) return `'${value}'`;
  if (!/[$"\\]/.test(value)) return `"${value}"`;
  throw new Error('.env values cannot combine a single quote with $, " or \\');
}

const APPENDED_HEADER = '# ── Added by the koonj CLI ──';

/**
 * Sets values in place, keeping each line's inline comment. Keys the
 * document does not have yet are appended under a marker comment.
 */
export function applyEnv(doc: EnvDocument, values: Record<string, string>): EnvDocument {
  const remaining = new Map(Object.entries(values));
  const lines = doc.lines.map((line): EnvLine => {
    if (line.kind !== 'entry' || !remaining.has(line.key)) return line;
    const value = remaining.get(line.key) ?? '';
    remaining.delete(line.key);
    const trailing = line.trailing.trim() === '' ? '' : line.trailing;
    return { ...line, value, trailing, raw: `${line.key}=${formatValue(value)}${trailing}` };
  });

  if (remaining.size > 0) {
    if (!lines.some((line) => line.kind === 'other' && line.raw === APPENDED_HEADER)) {
      if (lines.length > 0 && lines.at(-1)?.raw.trim() !== '') lines.push({ kind: 'other', raw: '' });
      lines.push({ kind: 'other', raw: APPENDED_HEADER });
    }
    for (const [key, value] of remaining) {
      lines.push({ kind: 'entry', key, value, trailing: '', raw: `${key}=${formatValue(value)}` });
    }
  }
  return { lines };
}

export function serializeEnv(doc: EnvDocument): string {
  return doc.lines.map((line) => line.raw).join('\n') + '\n';
}
