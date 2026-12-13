// Settings from the environment (on the server: /srv/portals/store/shared/store.env, read with node --env-file).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ssoConfigFromEnv } from '@ooa-portals/portal-core/modules/sso.mjs';
import { servicesFromEnv } from './lib/verify.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
/** ONEOFFICEAUTOMATION's public key (the product's License.VENDOR_PUBLIC_KEY): signed template catalogues must check out with it. */
export const VENDOR_PUBLIC_KEY = 'MCowBQYDK2VwAyEA5izC9CueL5Ke+I+88gmudgf4fs1wlxELhf9qRZ7J+uI=';

export function configFromEnv(env = process.env) {
  const baseUrl = (env.STORE_BASE_URL ?? 'http://localhost:3102').replace(/\/$/, '');
  const dataDir = path.resolve(env.STORE_DATA_DIR ?? path.join(here, '../data'));
  const oauth = {};
  if (env.GOOGLE_CLIENT_ID) oauth.google = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };
  if (env.GITHUB_CLIENT_ID) oauth.github = { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET };
  const sso = ssoConfigFromEnv(env, 'store');
  return {
    site: {
      id: 'store', name: 'ONEOFFICEAUTOMATION store', label: 'Store', cookie: 'ooa_store', css: 'store.css', audiences: [['staff', 'Staff'], ['member', 'Members']],
      // signed out: Register, Customer or partner sign in, Employee sign in. The store is open to anyone with a .com
      // account (SSO_OPEN=on), so all three show; only with single sign-on on (without it: the one Sign in button)
      ...(sso?.enabled ? { signIn: ['register', 'customer', 'employee'] } : {}),
      // the few words beside the sign-in form
      pitch: {
        title: 'Templates and toolkits for One CommandCenter',
        text: 'A free account lets you download items, report a problem with one, and apply to publish your own.',
        points: ['Every version checked automatically and by a reviewer', 'Templates in a signed catalogue', 'Works offline: install from the downloaded file'],
        shot: 'agents.png', alt: 'The Agents page of One CommandCenter, with sample data',
      },
    },
    publicDir: path.join(here, '../public'),
    port: Number(env.STORE_PORT ?? 3102),
    host: env.STORE_HOST ?? '127.0.0.1',
    baseUrl,
    secureCookies: baseUrl.startsWith('https://'),
    dataDir,
    db: env.DB_DIALECT === 'mysql'
      ? { dialect: 'mysql', host: env.DB_HOST ?? '127.0.0.1', port: Number(env.DB_PORT ?? 3306), user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME ?? 'ooa_store' }
      : { dialect: 'sqlite', file: env.SQLITE_FILE ?? path.join(dataDir, 'store.sqlite') },
    smtpUrl: env.SMTP_URL || null,
    mailFrom: env.MAIL_FROM ?? 'ONEOFFICEAUTOMATION store <store@oneofficeautomation.com>',
    setupToken: env.STORE_SETUP_TOKEN && env.STORE_SETUP_TOKEN.length >= 24 ? env.STORE_SETUP_TOKEN : null,
    oauth,
    // single sign-on with oneofficeautomation.com (SSO=on and the SSO_* values; see packages/portal-core/docs/SSO.md)
    sso,
    vendorPublicKey: env.VENDOR_PUBLIC_KEY || VENDOR_PUBLIC_KEY,
    // verification services (store phase 2): off until set; never the web server itself (README, "Verification services")
    verify: servicesFromEnv(env),
  };
}
