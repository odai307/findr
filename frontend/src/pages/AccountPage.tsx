import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Monitor, Moon, Sun } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, forgetSession, logout } from '../lib/api';
import { cn } from '../lib/cn';
import { useTheme, type ThemeSetting } from '../lib/theme';
import { useWorkspace } from '../lib/workspace';
import { Button } from '../ui/Button';
import { Dialog, useConfirm } from '../ui/Dialog';
import { Field, Input } from '../ui/Field';
import { Avatar, Badge, Card, CardHeader, ErrorNote, PageHeader } from '../ui/Surface';
import { useToast } from '../ui/Toast';

function PasswordCard({ hasPassword }: { hasPassword: boolean }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const change = useMutation({
    mutationFn: () =>
      api('/v1/me/password', {
        method: 'POST',
        body: JSON.stringify({
          ...(hasPassword && { currentPassword: current }),
          newPassword: next,
        }),
      }),
    onSuccess: () => {
      setCurrent('');
      setNext('');
      void queryClient.invalidateQueries({ queryKey: ['me'] });
      toast(hasPassword ? 'Password changed' : 'Password set');
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    change.mutate();
  };
  return (
    <Card>
      <CardHeader
        title="Password"
        description={
          hasPassword
            ? 'Change the password you sign in with.'
            : 'Add a password to sign in with your email as well.'
        }
      />
      <form onSubmit={submit} className="flex flex-col gap-3 p-5 sm:max-w-sm">
        {hasPassword && (
          <Field label="Current password">
            {(p) => (
              <Input
                {...p}
                type="password"
                required
                autoComplete="current-password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
              />
            )}
          </Field>
        )}
        <Field label="New password" hint="At least 10 characters.">
          {(p) => (
            <Input
              {...p}
              type="password"
              required
              minLength={10}
              autoComplete="new-password"
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
          )}
        </Field>
        {change.isError && (
          <ErrorNote>
            {change.error instanceof ApiError ? change.error.message : 'Could not save.'}
          </ErrorNote>
        )}
        <div>
          <Button type="submit" variant="primary" loading={change.isPending}>
            {hasPassword ? 'Change password' : 'Set password'}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function DeleteAccountCard({ email }: { email: string }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const remove = useMutation({
    mutationFn: () =>
      api('/v1/me', { method: 'DELETE', body: JSON.stringify({ confirmEmail: typed }) }),
    onSuccess: () => {
      queryClient.clear();
      forgetSession();
    },
  });
  const close = () => {
    setOpen(false);
    setTyped('');
    remove.reset();
  };
  return (
    <Card className="border-danger/40">
      <CardHeader title="Delete account" />
      <div className="flex flex-wrap items-center justify-between gap-3 p-5">
        <p className="max-w-lg text-sm text-muted">
          Removes you, your connections and everything indexed from them, and your conversations.
          Workspaces you own pass to another member, or are deleted if you're the only one.
        </p>
        <Button variant="danger" onClick={() => setOpen(true)}>
          Delete account
        </Button>
      </div>
      <Dialog
        open={open}
        onClose={close}
        title="Delete your account?"
        description="This can't be undone."
        footer={
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={remove.isPending}
              disabled={typed.trim().toLowerCase() !== email.toLowerCase()}
              onClick={() => remove.mutate()}
            >
              Delete forever
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <Field label={`Type ${email} to confirm`}>
            {(p) => (
              <Input
                {...p}
                autoComplete="off"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
              />
            )}
          </Field>
          {remove.isError && (
            <ErrorNote>
              {remove.error instanceof ApiError ? remove.error.message : 'Deleting failed.'}
            </ErrorNote>
          )}
        </div>
      </Dialog>
    </Card>
  );
}

export function AccountPage() {
  const { me } = useWorkspace();
  const { theme, setTheme } = useTheme();
  const [name, setName] = useState(me.user.name);
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();

  const rename = useMutation({
    mutationFn: (n: string) =>
      api('/v1/me', { method: 'PATCH', body: JSON.stringify({ name: n }) }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['me'] });
      toast('Name updated');
    },
    onError: (err) => toast(err instanceof ApiError ? err.message : 'Could not save.', 'error'),
  });
  const resend = useMutation({
    mutationFn: () => api('/v1/auth/resend-verification', { method: 'POST' }),
    onSuccess: () => toast(`Confirmation link sent to ${me.user.email}`),
    onError: (err) =>
      toast(err instanceof ApiError ? err.message : 'Could not send the link.', 'error'),
  });
  const logoutAll = useMutation({
    mutationFn: () => api('/v1/auth/logout-all', { method: 'POST' }),
    onSettled: () => void logout().then(() => queryClient.clear()),
  });

  const onSave = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim() && name.trim() !== me.user.name) rename.mutate(name.trim());
  };

  const themes: { value: ThemeSetting; label: string; icon: ReactNode }[] = [
    { value: 'light', label: 'Light', icon: <Sun className="size-4" /> },
    { value: 'dark', label: 'Dark', icon: <Moon className="size-4" /> },
    { value: 'system', label: 'System', icon: <Monitor className="size-4" /> },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Account" />

      <Card>
        <CardHeader title="Profile" />
        <div className="flex flex-col gap-5 p-5">
          <div className="flex items-center gap-3">
            <Avatar name={me.user.name} src={me.user.avatarUrl} size={44} />
            <div>
              <p className="font-medium">{me.user.email}</p>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
                {me.user.emailVerified ? (
                  <Badge tone="success">Email confirmed</Badge>
                ) : (
                  <>
                    <Badge tone="warning">Email not confirmed</Badge>
                    {me.user.hasPassword && (
                      <button
                        type="button"
                        className="text-accent hover:underline disabled:opacity-60"
                        disabled={resend.isPending}
                        onClick={() => resend.mutate()}
                      >
                        Send the confirmation link again
                      </button>
                    )}
                  </>
                )}
                {me.user.signInWithGoogle && <Badge>Google sign-in</Badge>}
              </div>
            </div>
          </div>
          <form onSubmit={onSave} className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="flex-1">
              <Field label="Display name">
                {(p) => (
                  <Input
                    {...p}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={100}
                  />
                )}
              </Field>
            </div>
            <Button
              type="submit"
              variant="primary"
              loading={rename.isPending}
              disabled={!name.trim() || name.trim() === me.user.name}
            >
              Save
            </Button>
          </form>
        </div>
      </Card>

      {!me.user.emailVerified && (
        <p className="-mt-3 text-sm text-muted">
          Until your email is confirmed, items shared with your address in Drive or Gmail don't show
          up in your results.
        </p>
      )}

      <PasswordCard hasPassword={me.user.hasPassword} />

      <Card>
        <CardHeader title="Appearance" description="Saved in this browser." />
        <div role="radiogroup" aria-label="Theme" className="grid gap-3 p-5 sm:grid-cols-3">
          {themes.map((t) => (
            <button
              key={t.value}
              type="button"
              role="radio"
              aria-checked={theme === t.value}
              onClick={() => setTheme(t.value)}
              className={cn(
                'flex items-center gap-2 rounded-md border px-3 py-2.5 text-sm',
                theme === t.value
                  ? 'border-accent bg-accent-soft font-medium text-accent'
                  : 'border-line hover:bg-surface-2',
              )}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
      </Card>

      <Card>
        <CardHeader title="Sessions" />
        <div className="flex flex-wrap items-center justify-between gap-3 p-5">
          <div>
            <p className="text-sm font-medium">Sign out of all devices</p>
            <p className="text-sm text-muted">
              Ends every session, including this one. Use it if you lost a device.
            </p>
          </div>
          <Button
            variant="danger"
            loading={logoutAll.isPending}
            onClick={async () => {
              const ok = await confirm({
                title: 'Sign out of all devices?',
                confirmLabel: 'Sign out everywhere',
                danger: true,
              });
              if (ok) logoutAll.mutate();
            }}
          >
            Sign out everywhere
          </Button>
        </div>
      </Card>

      <DeleteAccountCard email={me.user.email} />
    </div>
  );
}
