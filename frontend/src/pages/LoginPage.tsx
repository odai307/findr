import { useQuery } from '@tanstack/react-query';
import { Search, ShieldCheck, Sparkles } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  api,
  ApiError,
  devLogin,
  googleLoginUrl,
  passwordLogin,
  register,
  type Providers,
} from '../lib/api';
import { LogoMark } from '../components/Logo';
import { rememberNext, safeNext } from '../lib/next';
import { Button, buttonClass } from '../ui/Button';
import { Field, Input } from '../ui/Field';
import { Card, ErrorNote, Spinner } from '../ui/Surface';

function GoogleIcon() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden>
      <path
        fill="#4285F4"
        d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5a5.6 5.6 0 0 1-2.4 3.6v3h3.9c2.2-2.1 3.5-5.1 3.5-8.8Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.2 0 6-1.1 8-2.9l-3.9-3c-1.1.7-2.5 1.2-4.1 1.2-3.1 0-5.8-2.1-6.7-5H1.3v3.1A12 12 0 0 0 12 24Z"
      />
      <path fill="#FBBC05" d="M5.3 14.3a7.2 7.2 0 0 1 0-4.6V6.6h-4a12 12 0 0 0 0 10.8l4-3.1Z" />
      <path
        fill="#EA4335"
        d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4A12 12 0 0 0 1.3 6.6l4 3.1c.9-2.9 3.6-4.9 6.7-4.9Z"
      />
    </svg>
  );
}

const points = [
  {
    icon: <Search className="size-4" />,
    text: 'One search box across Gmail, Drive, Slack and more',
  },
  {
    icon: <Sparkles className="size-4" />,
    text: 'Answers written from your own documents, with sources',
  },
  {
    icon: <ShieldCheck className="size-4" />,
    text: 'You only ever see what you can see in the original app',
  },
];

/** Email + password: sign in, or create an account (tabs). */
function PasswordForm({ onError }: { onError: (message: string | null) => void }) {
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    onError(null);
    try {
      if (mode === 'signin') await passwordLogin(email, password);
      else await register({ email, name, password });
    } catch (err) {
      onError(err instanceof ApiError ? err.message : 'Could not reach the server. Is it running?');
    } finally {
      setBusy(false);
    }
  }

  const tab = (m: typeof mode, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={mode === m}
      onClick={() => {
        setMode(m);
        onError(null);
      }}
      className={`flex-1 rounded px-3 py-1.5 text-sm font-medium transition-colors ${
        mode === m ? 'bg-surface text-fg shadow-sm' : 'text-muted hover:text-fg'
      }`}
    >
      {label}
    </button>
  );

  return (
    <Card className="p-4">
      <div role="tablist" className="mb-4 flex gap-1 rounded-md bg-surface-2 p-1">
        {tab('signin', 'Sign in')}
        {tab('signup', 'Create account')}
      </div>
      <form onSubmit={submit} className="flex flex-col gap-3">
        {mode === 'signup' && (
          <Field label="Name">
            {(p) => (
              <Input
                {...p}
                required
                autoComplete="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            )}
          </Field>
        )}
        <Field label="Email">
          {(p) => (
            <Input
              {...p}
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
            />
          )}
        </Field>
        <Field
          label="Password"
          hint={
            mode === 'signup' ? 'At least 10 characters. A short phrase works well.' : undefined
          }
        >
          {(p) => (
            <Input
              {...p}
              type="password"
              required
              minLength={mode === 'signup' ? 10 : undefined}
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
        <Button type="submit" variant="primary" loading={busy}>
          {mode === 'signin' ? 'Sign in' : 'Create account'}
        </Button>
        {mode === 'signin' && (
          <Link to="/forgot-password" className="text-center text-sm text-accent hover:underline">
            Forgot your password?
          </Link>
        )}
      </form>
    </Card>
  );
}

function Divider() {
  return (
    <div className="flex items-center gap-3 text-xs text-muted">
      <span className="h-px flex-1 bg-line" />
      or
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

export function LoginPage() {
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));
  const providers = useQuery({
    queryKey: ['providers'],
    queryFn: () => api<Providers>('/v1/auth/providers'),
    // The free hosting plan puts the server to sleep when idle; waking it takes up to a minute.
    retry: 12,
    retryDelay: 5000,
  });
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(
    params.get('error') ? 'Google sign-in failed. Please try again.' : null,
  );
  const [busy, setBusy] = useState(false);

  async function onDevLogin(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await devLogin(email);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : 'Could not reach the server. Is it running?',
      );
    } finally {
      setBusy(false);
    }
  }

  const p = providers.data;
  return (
    <main className="grid min-h-screen lg:grid-cols-2">
      <section className="hidden flex-col justify-between bg-accent p-10 text-accent-fg lg:flex">
        <span className="inline-flex items-center gap-2.5 text-lg font-semibold">
          <LogoMark size={32} className="rounded-[9px] ring-2 ring-white/30" />
          Findr
        </span>
        <div>
          <h2 className="max-w-md text-3xl leading-tight font-semibold">
            Find anything your team has written, in seconds.
          </h2>
          <ul className="mt-8 flex flex-col gap-4">
            {points.map((pt) => (
              <li key={pt.text} className="flex items-center gap-3 text-sm opacity-90">
                <span className="flex size-8 items-center justify-center rounded-md bg-white/15">
                  {pt.icon}
                </span>
                {pt.text}
              </li>
            ))}
          </ul>
        </div>
        <span className="text-xs opacity-70">
          Portfolio project · demo data is a fictional company
        </span>
      </section>

      <section className="flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-sm">
          <LogoMark size={40} className="mb-5 lg:hidden" />
          <h1 className="text-2xl font-semibold tracking-tight">Welcome to Findr</h1>
          <p className="mt-1 text-sm text-muted">
            {next?.startsWith('/invite/')
              ? 'Sign in to accept your invitation.'
              : 'Search all your work apps in one place.'}
          </p>

          <div className="mt-8 flex flex-col gap-4">
            {providers.isLoading && (
              <Spinner
                label={
                  providers.failureCount > 0
                    ? 'Waking up the server… this can take up to a minute after a quiet spell.'
                    : 'Loading…'
                }
              />
            )}
            {providers.isError && (
              <ErrorNote>
                {import.meta.env.DEV ? (
                  <>
                    Can't reach the server. Start it with <code>pnpm dev</code>.
                  </>
                ) : (
                  "Can't reach the server right now. Please try again in a minute."
                )}
              </ErrorNote>
            )}

            {p?.google && (
              <a
                href={googleLoginUrl}
                onClick={() => rememberNext(next)}
                className={buttonClass('secondary', 'md', 'h-10 w-full')}
              >
                <GoogleIcon />
                Continue with Google
              </a>
            )}

            {p?.google && p.password && <Divider />}
            {p?.password && <PasswordForm onError={setError} />}
            {error && <ErrorNote>{error}</ErrorNote>}

            {p?.devLogin && (
              <details className="group rounded-md border border-dashed border-line p-3">
                <summary className="cursor-pointer text-sm text-muted select-none">
                  Development sign-in (no password)
                </summary>
                <form onSubmit={onDevLogin} className="mt-3 flex flex-col gap-3">
                  <Field
                    label="Email"
                    hint="Any address works. Only enabled for local development."
                  >
                    {(fp) => (
                      <Input
                        {...fp}
                        type="email"
                        required
                        autoComplete="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="you@example.com"
                      />
                    )}
                  </Field>
                  <Button type="submit" loading={busy}>
                    Sign in as this email
                  </Button>
                </form>
              </details>
            )}

            {p && !p.google && !p.devLogin && !p.password && (
              <ErrorNote>No sign-in method is configured on the server.</ErrorNote>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}
