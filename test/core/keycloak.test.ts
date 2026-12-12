import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../../src/core/bundle/fetch.js';
import { KeycloakAdmin, seededUsers } from '../../src/core/keycloak.js';

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

/** A tiny fake of the Keycloak endpoints the CLI uses. */
function fakeKeycloak(options: { adminOk?: boolean; validPasswords?: Record<string, string> } = {}) {
  const calls: Call[] = [];
  const uiClient = { id: 'ui-1', clientId: 'koonj-ui', redirectUris: ['http://localhost/*'], attributes: { 'post.logout.redirect.uris': 'http://localhost/*', other: 'keep' } };
  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ method, url, ...(body !== undefined && { body: body.startsWith('{') ? JSON.parse(body) : body }) });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

    if (url.endsWith('/realms/master/protocol/openid-connect/token')) {
      return options.adminOk === false ? json({ error: 'invalid_grant' }, 401) : json({ access_token: 't' });
    }
    if (url.endsWith('/realms/koonj/protocol/openid-connect/token')) {
      const params = new URLSearchParams(body);
      const ok = options.validPasswords?.[params.get('username') ?? ''] === params.get('password');
      return ok ? json({ access_token: 'u' }) : json({ error: 'invalid_grant' }, 401);
    }
    if (url.includes('/clients?clientId=koonj-ui')) return json([uiClient]);
    if (url.includes('/clients?clientId=koonj-agent')) return json([{ id: 'agent-1', clientId: 'koonj-agent' }]);
    if (url.endsWith('/clients/agent-1/client-secret')) return json({ type: 'secret', value: 's3cret' });
    if (method === 'PUT' && url.endsWith('/clients/ui-1')) {
      Object.assign(uiClient, JSON.parse(body ?? '{}'));
      return new Response(null, { status: 204 });
    }
    if (url.includes('/users?username=')) {
      return url.includes('missing') ? json([]) : json([{ id: 'user-1' }]);
    }
    if (url.endsWith('/users/user-1/reset-password')) return new Response(null, { status: 204 });
    return json({ error: `unexpected ${method} ${url}` }, 404);
  };
  return { fetchImpl, calls };
}

const admin = (fake: ReturnType<typeof fakeKeycloak>) => new KeycloakAdmin('http://127.0.0.1:8180', 'admin', 'pw', fake.fetchImpl);

describe('seededUsers', () => {
  it('finds the password users in the bundled realm', () => {
    const realm = JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures/realm-users.json'), 'utf8'));
    expect(seededUsers(realm)).toEqual([
      { username: 'admin@appsthatmatter.uk', password: 'KoonjDev-Admin-26!' },
      { username: 'viewer@appsthatmatter.uk', password: 'KoonjDev-Viewer-26!' },
    ]);
  });
});

describe('KeycloakAdmin', () => {
  it('updates the console redirect URIs once, keeping other attributes', async () => {
    const fake = fakeKeycloak();
    const client = admin(fake);
    expect(await client.setConsoleUrls(['http://koonj.lan:8080'])).toBe(true);
    const put = fake.calls.find((call) => call.method === 'PUT');
    expect(put?.body).toMatchObject({
      redirectUris: ['http://koonj.lan:8080/*'],
      attributes: { 'post.logout.redirect.uris': 'http://koonj.lan:8080/*', other: 'keep' },
    });
    expect(await client.setConsoleUrls(['http://koonj.lan:8080'])).toBe(false);
    expect(fake.calls.filter((call) => call.url.endsWith('/realms/master/protocol/openid-connect/token'))).toHaveLength(1);

    expect(await client.setConsoleUrls(['https://koonj.lan', 'http://localhost'])).toBe(true);
    expect(fake.calls.at(-1)?.body).toMatchObject({
      redirectUris: ['https://koonj.lan/*', 'http://localhost/*'],
      attributes: { 'post.logout.redirect.uris': 'https://koonj.lan/*##http://localhost/*' },
    });
    // Keycloak returns them in any order.
    expect(await client.setConsoleUrls(['http://localhost', 'https://koonj.lan'])).toBe(false);
  });

  it('checks a password against the koonj realm', async () => {
    const fake = fakeKeycloak({ validPasswords: { alice: 'right' } });
    expect(await admin(fake).acceptsPassword('alice', 'right')).toBe(true);
    expect(await admin(fake).acceptsPassword('alice', 'wrong')).toBe(false);
  });

  it('reads the agent secret and resets passwords', async () => {
    const fake = fakeKeycloak();
    const client = admin(fake);
    expect(await client.agentClientSecret()).toBe('s3cret');
    expect(await client.setPassword('admin@appsthatmatter.uk', 'new-password')).toBe(true);
    expect(fake.calls.at(-1)?.body).toEqual({ type: 'password', value: 'new-password', temporary: false });
    expect(await client.setPassword('missing@example.com', 'x')).toBe(false);
  });

  it('explains rejected admin credentials', async () => {
    await expect(admin(fakeKeycloak({ adminOk: false })).agentClientSecret()).rejects.toThrow(/rejected the admin credentials/);
  });

  it('explains an unreachable Keycloak', async () => {
    const down = new KeycloakAdmin('http://127.0.0.1:1', 'admin', 'pw', async () => {
      throw new TypeError('fetch failed');
    });
    await expect(down.agentClientSecret()).rejects.toThrow(/Could not reach Keycloak/);
  });
});
