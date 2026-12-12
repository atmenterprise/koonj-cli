import { KoonjError } from './errors.js';
import type { FetchLike } from './bundle/fetch.js';

export const KOONJ_REALM = 'koonj';

export interface RealmPlaceholder {
  name: string;
  /** Text after the colon in `${NAME:default}`; undefined when there is none. */
  defaultValue: string | undefined;
}

// Keycloak's import substitution: ${NAME} or ${NAME:default}, resolved from the container's environment.
// A default can itself hold a placeholder: ${NAME:${OTHER:default}}.
const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_.]*)(?::((?:\$\{[^{}]*\}|[^{}])*))?\}/g;

export function realmPlaceholders(text: string): RealmPlaceholder[] {
  const seen = new Map<string, RealmPlaceholder>();
  for (const match of text.matchAll(PLACEHOLDER)) {
    if (match[1] && !seen.has(match[1])) seen.set(match[1], { name: match[1], defaultValue: match[2] });
  }
  return [...seen.values()];
}

/** The realm as Keycloak imports it with this environment. Unresolvable placeholders are left as they are. */
export function renderRealm(text: string, env: Record<string, string | undefined>): string {
  return text.replace(PLACEHOLDER, (whole, name: string, fallback: string | undefined) => {
    const value = env[name];
    if (value !== undefined && value !== '') return value;
    return fallback === undefined ? whole : renderRealm(fallback, env);
  });
}

/**
 * Placeholders that would reach Keycloak unresolved: no value in .env and no
 * default. Keycloak would then keep the literal `${…}`, e.g. as a redirect URI.
 */
export function unresolvedRealmPlaceholders(text: string, env: Record<string, string | undefined>): string[] {
  return realmPlaceholders(renderRealm(text, env)).map((placeholder) => placeholder.name);
}

export interface SeededUser {
  username: string;
  password: string;
}

/**
 * Users the bundled realm creates with a fixed password. Those passwords are
 * public (they ship in the koonj repository), so installs replace them.
 */
export function seededUsers(realm: unknown): SeededUser[] {
  const users = (realm as { users?: { username?: string; credentials?: { type?: string; value?: string }[] }[] }).users ?? [];
  return users.flatMap((user) => {
    const credential = user.credentials?.find((c) => c.type === 'password' && typeof c.value === 'string');
    return user.username && credential?.value ? [{ username: user.username, password: credential.value }] : [];
  });
}

interface ClientRepresentation {
  id: string;
  clientId: string;
  redirectUris?: string[];
  attributes?: Record<string, string>;
  [key: string]: unknown;
}

/**
 * Minimal Keycloak admin REST client for the post-install steps the realm
 * import cannot do: rotating seeded passwords, reading the generated agent
 * secret, and updating the console's redirect URIs after the public URL
 * changes (the realm is only imported on Keycloak's first start).
 */
export class KeycloakAdmin {
  private token: string | null = null;

  constructor(
    /** Base URL reachable from this machine, e.g. http://127.0.0.1:8180. */
    private readonly baseUrl: string,
    private readonly username: string,
    private readonly password: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private async login(): Promise<string> {
    if (this.token) return this.token;
    const response = await this.send(`${this.baseUrl}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'admin-cli',
        username: this.username,
        password: this.password,
      }).toString(),
    });
    if (response.status === 401) {
      throw new KoonjError(
        'Keycloak rejected the admin credentials from .env.',
        'KEYCLOAK_ADMIN_PASSWORD only applies when Keycloak first creates its database. If you changed it later, change it back.',
      );
    }
    const body = (await this.ok(response, 'sign in to Keycloak')) as { access_token?: string };
    if (!body.access_token) throw new KoonjError('Keycloak did not return an access token.');
    this.token = body.access_token;
    return this.token;
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      throw new KoonjError(`Could not reach Keycloak at ${this.baseUrl}.`, 'Check that the keycloak service is healthy: koonj status', {
        cause: error,
      });
    }
  }

  private async ok(response: Response, action: string): Promise<unknown> {
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      throw new KoonjError(`Failed to ${action}: HTTP ${response.status}${detail ? ` ${detail}` : ''}`);
    }
    const text = await response.text();
    return text ? (JSON.parse(text) as unknown) : null;
  }

  private async api(method: string, path: string, action: string, body?: unknown): Promise<unknown> {
    const token = await this.login();
    const response = await this.send(`${this.baseUrl}/admin/realms/${KOONJ_REALM}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return this.ok(response, action);
  }

  private async client(clientId: string): Promise<ClientRepresentation> {
    const clients = (await this.api('GET', `/clients?clientId=${encodeURIComponent(clientId)}`, `find the ${clientId} client`)) as
      | ClientRepresentation[]
      | null;
    const client = clients?.[0];
    if (!client) throw new KoonjError(`The ${clientId} client is missing from the ${KOONJ_REALM} realm.`);
    return client;
  }

  /** The koonj-agent client secret Keycloak generated during the realm import. */
  async agentClientSecret(): Promise<string> {
    const client = await this.client('koonj-agent');
    const secret = (await this.api('GET', `/clients/${client.id}/client-secret`, 'read the agent client secret')) as {
      value?: string;
    } | null;
    if (!secret?.value) throw new KoonjError('Keycloak has no secret for the koonj-agent client.');
    return secret.value;
  }

  /** Limits the console client's login and logout redirects to `urls`. Returns false if nothing changed. */
  async setConsoleUrls(urls: readonly string[]): Promise<boolean> {
    const client = await this.client('koonj-ui');
    const patterns = urls.map((url) => `${url}/*`);
    const same = (current: readonly string[]) => current.length === patterns.length && patterns.every((pattern) => current.includes(pattern));
    const attributes = client.attributes ?? {};
    // Keycloak joins post-logout URIs with ##.
    if (same(client.redirectUris ?? []) && same((attributes['post.logout.redirect.uris'] ?? '').split('##'))) {
      return false;
    }
    await this.api('PUT', `/clients/${client.id}`, 'update the console redirect URIs', {
      ...client,
      redirectUris: patterns,
      attributes: { ...attributes, 'post.logout.redirect.uris': patterns.join('##') },
    });
    return true;
  }

  /** Whether `username` can still sign in to the koonj realm with `password`. */
  async acceptsPassword(username: string, password: string): Promise<boolean> {
    const response = await this.send(`${this.baseUrl}/realms/${KOONJ_REALM}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username, password }).toString(),
    });
    await response.body?.cancel();
    return response.ok;
  }

  /** Sets a user's password. Returns false when the user does not exist. */
  async setPassword(username: string, password: string): Promise<boolean> {
    const users = (await this.api(
      'GET',
      `/users?username=${encodeURIComponent(username)}&exact=true`,
      `find user ${username}`,
    )) as { id: string }[] | null;
    const user = users?.[0];
    if (!user) return false;
    await this.api('PUT', `/users/${user.id}/reset-password`, `set the password for ${username}`, {
      type: 'password',
      value: password,
      temporary: false,
    });
    return true;
  }
}
