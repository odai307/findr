/**
 * The connector contract. A connector only knows how to talk to one app (Gmail, Drive, Slack,
 * the demo dataset…). Everything else — locking, cursor saving, credentials, file parsing,
 * chunking, embedding, retries — is done by the sync engine, so a new connector stays small.
 */

export type DocumentType = 'email' | 'file' | 'message_thread' | 'page' | 'issue' | 'pull_request';

/** Opaque, JSON-serializable position in a provider's listing or change feed. */
export type Cursor = unknown;

/** Decrypted credentials for one connection (OAuth tokens, API tokens…). */
export type Credentials = Record<string, unknown>;

export interface SourceDocument {
  /** The provider's own ID. Stable across syncs. */
  externalId: string;
  type: DocumentType;
  title: string | null;
  url: string;
  author?: { name?: string; email?: string };
  /** Thread, channel, folder or repo name. */
  container?: string;
  createdAt: Date;
  updatedAt: Date;
  /**
   * Who may see it, as principals:
   *   user:<platform user id> · email:<address> · group:<provider>:<id> · domain:<domain> ·
   *   workspace:<workspace id>
   */
  acl: string[];
  /**
   * A version marker from the provider (Drive's `version`, an etag…). When it matches what was
   * indexed last time, the document is skipped without downloading anything.
   */
  revision?: string;
  content:
    | { kind: 'text'; text: string; format: 'plain' | 'markdown' | 'html' }
    /** Binary files: downloaded only when needed, then converted to text by the parser. */
    | {
        kind: 'file';
        mimeType: string;
        sizeBytes: number;
        filename: string;
        download: () => Promise<Buffer>;
      };
  metadata?: Record<string, unknown>;
}

export interface SyncBatch {
  upserts: SourceDocument[];
  /** External IDs removed at the source. */
  deletions: string[];
  /** Saved only after this batch is committed, so a crash re-processes it rather than losing it. */
  cursor: Cursor;
}

/** Members of a group (a private Slack channel, a GitHub team…), identified by email. */
export interface GroupMembership {
  /** The principal documents use, e.g. `group:slack:C0123`. */
  principal: string;
  emails: string[];
}

export interface SyncContext {
  connectionId: string;
  workspaceId: string;
  /** The platform user who connected the account. Their personal items get `user:<id>`. */
  ownerUserId: string;
  /**
   * Who the connection is shared with in Findr. Apps that don't expose per-item permissions
   * (Notion, private GitHub repos) use it: personal → only the owner, workspace → everyone.
   */
  visibility: 'personal' | 'workspace';
  signal: AbortSignal;
  /** Decrypted credentials (null for the demo connector). */
  credentials: Credentials | null;
  /** Saves updated credentials, e.g. after refreshing an access token. */
  saveCredentials(credentials: Credentials): Promise<void>;
}

export interface Connector {
  provider: string;

  /**
   * Captures the provider's "changes since now" token (Gmail historyId, Drive startPageToken)
   * BEFORE a full sync lists anything, so changes made during the full sync aren't missed.
   */
  getIncrementalCursor(ctx: SyncContext): Promise<Cursor>;

  /** Lists everything, in batches. Resumes from `resumeCursor` after a crash. */
  fullSync(ctx: SyncContext, resumeCursor?: Cursor): AsyncGenerator<SyncBatch>;

  /** Changes since `cursor`. The last batch's cursor becomes the next starting point. */
  incrementalSync(ctx: SyncContext, cursor: Cursor): AsyncGenerator<SyncBatch>;

  /** Optional: current members of the groups this connection's documents are shared with. */
  listGroups?(ctx: SyncContext): Promise<GroupMembership[]>;

  /** Optional: rebuilds specific documents by key (used by live events). */
  refreshItems?(ctx: SyncContext, keys: string[]): Promise<SyncBatch>;
}

/**
 * The provider rejected the credentials for good (revoked access, deleted token). The sync engine
 * marks the connection `revoked` so the UI can ask the user to reconnect, instead of retrying.
 */
export class ConnectorAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectorAuthError';
  }
}

/**
 * Something must be set up on the provider's side first (e.g. a Google API switched off in the
 * Cloud project). The sync stops with this message for the user; credentials are still fine.
 */
export class ConnectorSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectorSetupError';
  }
}

/** A provider rate limit; the sync fails gracefully and the next scheduled run continues. */
export class ConnectorRateLimitError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
    this.name = 'ConnectorRateLimitError';
  }
}
