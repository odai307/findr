import type { Config } from '../shared/config.js';
import { createDemoConnector } from './demo/index.js';
import { createDriveConnector } from './gdrive/index.js';
import { createGmailConnector } from './gmail/index.js';
import { createGitHubConnector } from './github/index.js';
import { createNotionConnector } from './notion/index.js';
import { createSlackConnector } from './slack/index.js';
import type { Connector } from './types.js';

export type ConnectorRegistry = (provider: string) => Connector;

/** Maps a provider name to its connector, built from the server's config. */
export function defaultConnectorRegistry(
  config?: Config,
  fetchImpl?: typeof fetch,
): ConnectorRegistry {
  const demo = createDemoConnector();
  const google = {
    clientId: config?.GOOGLE_CLIENT_ID ?? '',
    clientSecret: config?.GOOGLE_CLIENT_SECRET ?? '',
    ...(fetchImpl && { fetchImpl }),
  };
  const connectors: Record<string, () => Connector> = {
    demo: () => demo,
    gdrive: () => createDriveConnector(google),
    gmail: () => createGmailConnector(google),
    slack: () => createSlackConnector({ ...(fetchImpl && { fetchImpl }) }),
    notion: () => createNotionConnector({ ...(fetchImpl && { fetchImpl }) }),
    github: () => createGitHubConnector({ ...(fetchImpl && { fetchImpl }) }),
  };
  return (provider) => {
    const make = connectors[provider];
    if (!make) throw new Error(`No connector for provider "${provider}"`);
    return make();
  };
}
