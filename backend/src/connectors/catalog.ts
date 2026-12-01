import type { ProviderId } from '../connections/connect.js';
import type { Config } from '../shared/config.js';
import { DRIVE_SCOPE } from './gdrive/index.js';

/**
 * Every app Findr can connect, how it connects, and whether this server is set up for it.
 * Token-based providers have a `verify` function that checks the pasted token with the app.
 */

export interface VerifiedAccount {
  externalAccountId: string;
  displayName: string;
  credentials: Record<string, unknown>;
}

export interface TokenField {
  name: string;
  label: string;
  placeholder: string;
  optional?: boolean;
  help: string;
}

export interface Integration {
  provider: ProviderId;
  name: string;
  description: string;
  method: 'demo' | 'oauth' | 'token';
  /** Default for new connections: personal (only you see the connection card) or shared. */
  visibility: 'personal' | 'workspace';
  /** Google OAuth scopes the connection needs. */
  scopes?: string[];
  fields?: TokenField[];
  /** Null when ready; otherwise what the server admin still has to set up. */
  setupNeeded(config: Config): string | null;
  /** Token providers: checks the pasted values with the app and identifies the account. */
  verify?(values: Record<string, string>, fetchImpl: typeof fetch): Promise<VerifiedAccount>;
  docsUrl?: string;
}

const needsKey = (config: Config) =>
  config.CREDENTIALS_KEY
    ? null
    : 'Set CREDENTIALS_KEY in backend/.env (run `pnpm --filter backend gen:keys`).';
const needsGoogle = (config: Config) =>
  needsKey(config) ??
  (config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET
    ? null
    : 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in backend/.env.');

export const integrations: Integration[] = [
  {
    provider: 'demo',
    name: 'Demo data',
    description: 'A fictional company, Tamarind Labs: 82 emails, docs and Slack threads.',
    method: 'demo',
    visibility: 'workspace',
    setupNeeded: () => null,
  },
  {
    provider: 'gdrive',
    name: 'Google Drive',
    description: 'Docs, Sheets, Slides, PDFs and Office files, with Drive sharing permissions.',
    method: 'oauth',
    visibility: 'personal',
    scopes: [DRIVE_SCOPE],
    setupNeeded: needsGoogle,
    docsUrl: 'https://console.cloud.google.com/apis/library/drive.googleapis.com',
  },
];

export function findIntegration(provider: string) {
  return integrations.find((i) => i.provider === provider);
}
