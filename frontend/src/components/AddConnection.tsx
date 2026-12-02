import { useMutation } from '@tanstack/react-query';
import {
  Database,
  ExternalLink,
  FileText,
  GitBranch,
  Mail,
  MessageSquare,
  NotebookPen,
  Upload,
  Wrench,
} from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, type Integration } from '../lib/api';
import { safeUrl } from '../lib/safe-url';
import { useWorkspace } from '../lib/workspace';
import { Button } from '../ui/Button';
import { CopyField } from '../ui/CopyButton';
import { Dialog } from '../ui/Dialog';
import { Field, Input } from '../ui/Field';
import { Badge, Card, ErrorNote } from '../ui/Surface';
import { useToast } from '../ui/Toast';

export const providerIcon: Record<string, ReactNode> = {
  demo: <Database className="size-5" />,
  upload: <Upload className="size-5" />,
  gdrive: <FileText className="size-5" />,
  gmail: <Mail className="size-5" />,
  slack: <MessageSquare className="size-5" />,
  notion: <NotebookPen className="size-5" />,
  github: <GitBranch className="size-5" />,
};

/**
 * Starts connecting an app: OAuth apps send the browser to the provider's consent screen (it
 * comes back to /connections?connected=… or ?error=…); token apps open a form.
 */
export function useConnect(onTokenForm: (i: Integration) => void, onUpload?: () => void) {
  const { workspace } = useWorkspace();
  const toast = useToast();
  const authorize = useMutation({
    mutationFn: (provider: string) =>
      api<{ authorizeUrl: string }>(
        `/v1/workspaces/${workspace.id}/connections/${provider}/authorize`,
        { method: 'POST' },
      ),
    onSuccess: ({ authorizeUrl }) => window.location.assign(authorizeUrl),
    onError: (err) =>
      toast(err instanceof ApiError ? err.message : 'Could not start connecting.', 'error'),
  });
  return {
    pending: authorize.isPending ? authorize.variables : null,
    start(i: Integration) {
      if (i.method === 'oauth') authorize.mutate(i.provider);
      else if (i.method === 'token') onTokenForm(i);
      else if (i.method === 'upload') onUpload?.();
    },
  };
}

/** The form for apps connected with a pasted token (Slack, Notion, GitHub). */
export function TokenDialog({
  integration,
  onClose,
  onConnected,
}: {
  integration: Integration | null;
  onClose: () => void;
  onConnected: () => void;
}) {
  const { workspace } = useWorkspace();
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const connect = useMutation({
    mutationFn: () =>
      api<{ id: string; reconnected: boolean }>(
        `/v1/workspaces/${workspace.id}/connections/${integration!.provider}/token`,
        { method: 'POST', body: JSON.stringify(values) },
      ),
    onSuccess: () => {
      setValues({});
      setError(null);
      onConnected();
    },
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Connecting failed. Try again.'),
  });
  const close = () => {
    setValues({});
    setError(null);
    onClose();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    connect.mutate();
  };
  const docs = safeUrl(integration?.docsUrl);

  return (
    <Dialog
      open={integration !== null}
      onClose={close}
      title={`Connect ${integration?.name ?? ''}`}
      description={integration?.description}
    >
      {integration && (
        <form id="token-form" onSubmit={submit} className="flex flex-col gap-4">
          {integration.fields.map((f) => (
            <Field
              key={f.name}
              label={f.optional ? `${f.label} (optional)` : f.label}
              hint={f.help}
            >
              {(p) => (
                <Input
                  {...p}
                  type={/token|secret/i.test(f.name) ? 'password' : 'text'}
                  autoComplete="off"
                  spellCheck={false}
                  required={!f.optional}
                  placeholder={f.placeholder}
                  value={values[f.name] ?? ''}
                  onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
                />
              )}
            </Field>
          ))}
          {docs && (
            <a
              href={docs}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-sm text-accent hover:underline"
            >
              How to create the token <ExternalLink className="size-3.5" aria-hidden />
            </a>
          )}
          <p className="text-xs text-muted">
            The token is checked with {integration.name}, then stored encrypted. Findr only reads.
          </p>
          {error && <ErrorNote>{error}</ErrorNote>}
          <div className="flex justify-end gap-2 pb-1">
            <Button type="button" variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={connect.isPending}>
              Connect
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

/** One card in the "Add a connection" grid. */
export function IntegrationCard({
  integration: i,
  connected,
  pending,
  onConnect,
  onDemo,
  demoPending,
}: {
  integration: Integration;
  connected: boolean;
  pending: boolean;
  onConnect: () => void;
  onDemo: () => void;
  demoPending: boolean;
}) {
  const [showSetup, setShowSetup] = useState(false);
  const ready = i.setupNeeded === null;
  return (
    <Card className="flex flex-col p-4">
      <div className="flex items-center gap-3">
        <span
          className={`flex size-9 items-center justify-center rounded-md ${
            ready ? 'bg-accent-soft text-accent' : 'bg-surface-2 text-muted'
          }`}
          aria-hidden
        >
          {providerIcon[i.provider] ?? <Database className="size-5" />}
        </span>
        <span className="font-medium">{i.name}</span>
        {connected && <Badge tone="success">Connected</Badge>}
        {!ready && <Badge tone="warning">Setup needed</Badge>}
      </div>
      <p className="mt-2 flex-1 text-sm text-muted">{i.description}</p>
      {ready ? (
        <Button
          className="mt-4"
          variant={connected ? 'secondary' : 'primary'}
          size="sm"
          loading={i.method === 'demo' ? demoPending : pending}
          disabled={i.method === 'demo' && connected}
          onClick={i.method === 'demo' ? onDemo : onConnect}
        >
          {i.method === 'upload'
            ? connected
              ? 'Upload more files'
              : 'Upload files'
            : i.method === 'demo' && connected
              ? 'Connected'
              : connected
                ? 'Connect another account'
                : 'Connect'}
        </Button>
      ) : (
        <Button
          className="mt-4"
          size="sm"
          icon={<Wrench className="size-3.5" />}
          onClick={() => setShowSetup(true)}
        >
          How to set it up
        </Button>
      )}
      <Dialog
        open={showSetup}
        onClose={() => setShowSetup(false)}
        title={`Set up ${i.name}`}
        description="The server needs this before anyone can connect the app."
      >
        <div className="flex flex-col gap-3 text-sm">
          <p>{i.setupNeeded}</p>
          {i.redirectUri && (
            <div className="flex flex-col gap-1.5">
              <span className="font-medium">Authorized redirect URI</span>
              <CopyField value={i.redirectUri} toast="Redirect URI copied" />
            </div>
          )}
          {safeUrl(i.docsUrl) && (
            <a
              href={safeUrl(i.docsUrl)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-accent hover:underline"
            >
              Open the {i.name} developer page <ExternalLink className="size-3.5" aria-hidden />
            </a>
          )}
          <p className="text-xs text-muted">
            The full steps are in the README under "Connecting real apps". After changing{' '}
            <code>backend/.env</code>, restart the server.
          </p>
        </div>
      </Dialog>
    </Card>
  );
}
