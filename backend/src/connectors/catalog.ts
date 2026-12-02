import type { ProviderId } from '../connections/connect.js';
import type { Config } from '../shared/config.js';
import { DRIVE_SCOPE } from './gdrive/index.js';
import { GMAIL_SCOPE } from './gmail/index.js';
import { verifyGitHubToken } from './github/index.js';
import { verifyNotionToken } from './notion/index.js';
import { verifySlackToken } from './slack/index.js';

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
  method: 'demo' | 'upload' | 'oauth' | 'token';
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
    provider: 'upload',
    name: 'Upload files',
    description:
      'PDF, Word, PowerPoint, Excel, text and CSV files from your computer. Visible to you, or to everyone if you share them.',
    method: 'upload',
    visibility: 'personal',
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
  {
    provider: 'gmail',
    name: 'Gmail',
    description: 'Your email threads from the last year. Always visible only to you.',
    method: 'oauth',
    visibility: 'personal',
    scopes: [GMAIL_SCOPE],
    setupNeeded: needsGoogle,
    docsUrl: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com',
  },
  {
    provider: 'slack',
    name: 'Slack',
    description:
      'Channels the Findr bot is added to. Private channels stay visible only to their members.',
    method: 'token',
    visibility: 'workspace',
    fields: [
      {
        name: 'botToken',
        label: 'Bot token',
        placeholder: 'xoxb-…',
        help: 'Slack app → OAuth & Permissions → Bot User OAuth Token.',
      },
      {
        name: 'appToken',
        label: 'App-level token (for live updates)',
        placeholder: 'xapp-…',
        optional: true,
        help: 'Slack app → Basic Information → App-Level Tokens (scope connections:write), with Socket Mode on.',
      },
    ],
    setupNeeded: needsKey,
    verify: verifySlackToken,
    docsUrl: 'https://api.slack.com/apps',
  },
  {
    provider: 'notion',
    name: 'Notion',
    description:
      'Pages shared with your Findr integration. Visible to you, or to everyone if you share the connection.',
    method: 'token',
    visibility: 'personal',
    fields: [
      {
        name: 'token',
        label: 'Internal integration secret',
        placeholder: 'ntn_…',
        help: 'notion.so/profile/integrations → New integration → copy the secret, then share pages with it (••• → Connections).',
      },
    ],
    setupNeeded: needsKey,
    verify: verifyNotionToken,
    docsUrl: 'https://www.notion.so/profile/integrations',
  },
  {
    provider: 'github',
    name: 'GitHub',
    description: 'Issues, pull requests and READMEs of your 30 most active repositories.',
    method: 'token',
    visibility: 'personal',
    fields: [
      {
        name: 'token',
        label: 'Personal access token',
        placeholder: 'github_pat_…',
        help: 'GitHub → Settings → Developer settings → Fine-grained tokens, read-only access to Issues, Pull requests and Contents.',
      },
    ],
    setupNeeded: needsKey,
    verify: verifyGitHubToken,
    docsUrl: 'https://github.com/settings/personal-access-tokens/new',
  },
];

export function findIntegration(provider: string) {
  return integrations.find((i) => i.provider === provider);
}
