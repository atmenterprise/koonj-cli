import { createPrivateKey, X509Certificate, type KeyObject } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute, join, relative } from 'node:path';
import { keycloakCertificate, keycloakUrl, servesHttps, uiUrl } from '../config/derive.js';
import type { KoonjConfig } from '../config/schema.js';
import { isNodeError } from '../fs.js';
import type { Deps } from './context.js';
import type { Check, CheckStatus } from './doctor.js';

/**
 * Checks the certificate files a config points at, before Koonj's containers
 * do. The CLI only reads them: it never creates, copies or changes a
 * certificate, and nothing from a key file reaches a message.
 */

const EXPIRY_WARNING_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;

class TlsProblem extends Error {
  constructor(
    message: string,
    readonly hint?: string,
    readonly status: CheckStatus = 'fail',
  ) {
    super(message);
  }
}

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function readPem(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) throw new TlsProblem(`${path} does not exist.`);
    // Docker may still be able to read it (for example a key owned by root), so this is not a failure.
    if (isNodeError(error, 'EACCES') || isNodeError(error, 'EPERM')) {
      throw new TlsProblem(`Could not check ${path}: your user is not allowed to read it.`, undefined, 'warn');
    }
    throw new TlsProblem(`Could not read ${path}.`);
  }
}

function certificates(text: string, path: string): X509Certificate[] {
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0) throw new TlsProblem(`${path} is not a PEM certificate.`);
  try {
    return blocks.map((block) => new X509Certificate(block));
  } catch {
    throw new TlsProblem(`${path} contains an invalid certificate.`);
  }
}

function privateKey(text: string, path: string): KeyObject {
  try {
    return createPrivateKey(text);
  } catch {
    throw new TlsProblem(`${path} is not an unencrypted PEM private key.`, 'Koonj cannot ask for a passphrase. Remove it with: openssl pkey -in <key> -out <new key>');
  }
}

function covers(certificate: X509Certificate, host: string): boolean {
  return (isIP(host) ? certificate.checkIP(host) : certificate.checkHost(host)) !== undefined;
}

/** Reads a certificate and its key, and checks that they belong together. */
async function loadPair(certPath: string, keyPath: string): Promise<X509Certificate> {
  const [certificate] = certificates(await readPem(certPath), certPath);
  const key = privateKey(await readPem(keyPath), keyPath);
  if (!certificate?.checkPrivateKey(key)) throw new TlsProblem(`${keyPath} does not belong to the first certificate in ${certPath}.`);
  return certificate;
}

/** Runs one check, turning a {@link TlsProblem} into its result. */
async function check(id: string, run: () => Promise<Check[]>): Promise<Check[]> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof TlsProblem)) throw error;
    return [{ id, status: error.status, message: error.message, ...(error.hint !== undefined && { hint: error.hint }) }];
  }
}

/** deployment/ is replaced by every upgrade, so files kept there would be lost. */
function refuseDeploymentDir(path: string, deps: Deps): void {
  if (within(path, deps.paths.deploymentDir)) {
    throw new TlsProblem(`${path} is inside ${deps.paths.deploymentDir}, which upgrades replace.`, `Keep it somewhere else, for example in ${join(deps.paths.home, 'certs')}.`);
  }
}

async function requireDirectory(path: string): Promise<void> {
  const info = await stat(path).catch(() => null);
  if (!info?.isDirectory()) throw new TlsProblem(`The certificate folder ${path} does not exist.`);
}

function expiryCheck(id: string, certificate: X509Certificate, path: string, now: Date, expired: CheckStatus): Check | null {
  const expires = new Date(certificate.validTo);
  const day = expires.toISOString().slice(0, 10);
  const hint = 'Replace the certificate files, then run `koonj restart`.';
  if (expires <= now) return { id, status: expired, message: `The certificate ${path} expired on ${day}.`, hint };
  if (expires.getTime() - now.getTime() < EXPIRY_WARNING_DAYS * DAY) return { id, status: 'warn', message: `The certificate ${path} expires on ${day}.`, hint };
  return null;
}

/** The container sees only the mounted folder, so a link leading out of it is broken there (Certbot's live/ folder). */
async function refuseOutsideLinks(dir: string, path: string): Promise<void> {
  const [root, target] = await Promise.all([realpath(dir), realpath(path).catch(() => null)]);
  if (target !== null && !within(target, root)) {
    throw new TlsProblem(
      `${path} links to ${target}, outside the certificate folder.`,
      'Set tls.certDir to a folder that holds both. For Certbot: tls.certDir /etc/letsencrypt and tls.certFile live/<domain>/fullchain.pem.',
    );
  }
}

/** Keycloak runs as user 1000, group 0. Docker Desktop hides host permissions, so only Linux needs this. */
async function keycloakCanRead(path: string): Promise<Check[]> {
  const info = await stat(path);
  const readable = info.uid === 1000 ? info.mode & 0o400 : info.gid === 0 ? info.mode & 0o040 : info.mode & 0o004;
  if (readable) return [];
  return [
    {
      id: 'tls-keycloak-key',
      status: 'warn',
      message: `Keycloak may not be able to read ${path}: it runs as user 1000, group 0.`,
      hint: `Give it access: sudo chgrp 0 ${path} && sudo chmod 640 ${path}`,
    },
  ];
}

async function httpsChecks(config: KoonjConfig, deps: Deps): Promise<Check[]> {
  const { tls } = config;
  const dir = tls.certDir ?? '';
  const folder = await check('tls-certificate', async () => {
    refuseDeploymentDir(dir, deps);
    await requireDirectory(dir);
    return [];
  });
  if (folder.length > 0) return folder;

  const web = { id: 'tls-certificate', cert: tls.certFile, key: tls.keyFile, hosts: [new URL(uiUrl(config)).hostname] };
  const own = keycloakCertificate(config);
  const keycloak = { id: 'tls-keycloak-certificate', ...(own ?? { cert: web.cert, key: web.key }), hosts: [new URL(keycloakUrl(config)).hostname] };
  const pairs = own ? [web, keycloak] : [{ ...web, hosts: [...new Set([...web.hosts, ...keycloak.hosts])] }];

  const checks: Check[] = [];
  if (!own && (tls.keycloakCertFile || tls.keycloakKeyFile)) {
    const missing = tls.keycloakCertFile ? 'tls.keycloakKeyFile' : 'tls.keycloakCertFile';
    checks.push({ id: 'tls-keycloak-certificate', status: 'warn', message: `Keycloak uses the console certificate until ${missing} is set too.` });
  }
  for (const { id, cert, key, hosts } of pairs) {
    checks.push(
      ...(await check(id, async () => {
        const path = join(dir, cert);
        const certificate = await loadPair(path, join(dir, key));
        await refuseOutsideLinks(dir, path);
        await refuseOutsideLinks(dir, join(dir, key));
        const problems: Check[] = [];
        const expiry = expiryCheck(id, certificate, path, deps.now(), 'warn');
        if (expiry) problems.push(expiry);
        // A warning: a proxy in front of Koonj may present its own certificate to browsers.
        const missing = hosts.filter((host) => !covers(certificate, host));
        if (missing.length > 0) {
          problems.push({
            id,
            status: 'warn',
            message: `The certificate ${path} does not cover ${missing.join(' or ')}, so browsers will reject it.`,
            hint: 'Use a certificate that includes every hostname people use to reach Koonj and Keycloak.',
          });
        }
        return problems.length > 0 ? problems : [{ id, status: 'pass', message: `Certificate ${path} covers ${hosts.join(' and ')}` }];
      })),
    );
  }
  if (deps.platform === 'linux' && checks.every((entry) => entry.status !== 'fail')) {
    checks.push(...(await keycloakCanRead(join(dir, keycloak.key)).catch(() => [])));
  }
  return checks;
}

function internalChecks(dir: string, deps: Deps): Promise<Check[]> {
  const id = 'tls-internal';
  return check(id, async () => {
    refuseDeploymentDir(dir, deps);
    await requireDirectory(dir);
    const path = join(dir, 'tls.crt');
    const caPath = join(dir, 'ca.crt');
    certificates(await readPem(caPath), caPath);
    const certificate = await loadPair(path, join(dir, 'tls.key'));
    // Koonj checks these names and the expiry date, and cannot connect when either is wrong.
    const missing = ['postgres', 'rabbitmq'].filter((host) => !covers(certificate, host));
    if (missing.length > 0) throw new TlsProblem(`The certificate ${path} does not cover ${missing.join(' or ')}.`, 'It must include the names postgres and rabbitmq.');
    const expiry = expiryCheck(id, certificate, path, deps.now(), 'fail');
    return [expiry ?? { id, status: 'pass', message: `Certificate ${path} covers postgres and rabbitmq` }];
  });
}

function caBundleChecks(path: string, deps: Deps): Promise<Check[]> {
  const id = 'tls-ca-bundle';
  return check(id, async () => {
    refuseDeploymentDir(path, deps);
    const count = certificates(await readPem(path), path).length;
    return [{ id, status: 'pass', message: `${path} adds ${count} trusted ${count === 1 ? 'CA' : 'CAs'}` }];
  });
}

/** Checks the certificates this config uses. Empty when it uses none. */
export async function tlsChecks(config: KoonjConfig, deps: Deps): Promise<Check[]> {
  return [
    ...(servesHttps(config) ? await httpsChecks(config, deps) : []),
    ...(config.tls.internalDir ? await internalChecks(config.tls.internalDir, deps) : []),
    ...(config.tls.caBundle ? await caBundleChecks(config.tls.caBundle, deps) : []),
  ];
}
