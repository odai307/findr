import { useMutation } from '@tanstack/react-query';
import { CheckCircle2, MailCheck } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, ApiError } from '../lib/api';
import { Logo } from '../components/Logo';
import { useAuthStatus } from '../lib/auth';
import { Button, buttonClass } from '../ui/Button';
import { Field, Input } from '../ui/Field';
import { Card, ErrorNote, Spinner } from '../ui/Surface';

/** Pages reached from emailed links: forgot password, reset password, verify email. */

function Frame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-12">
      <div className="w-full max-w-sm">
        <Link to="/" className="text-lg">
          <Logo />
        </Link>
        <h1 className="mt-6 text-2xl font-semibold tracking-tight">{title}</h1>
        <div className="mt-6 flex flex-col gap-4">{children}</div>
      </div>
    </main>
  );
}

const message = (err: unknown) =>
  err instanceof ApiError ? err.message : 'Could not reach the server. Try again.';

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const send = useMutation({
    mutationFn: () =>
      api('/v1/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send.mutate();
  };
  return (
    <Frame title="Reset your password">
      {send.isSuccess ? (
        <Card className="flex gap-3 p-4 text-sm">
          <MailCheck className="size-5 shrink-0 text-success" aria-hidden />
          <p>
            If an account uses <strong>{email}</strong>, a reset link is on its way. It works once
            and expires in 30 minutes.
          </p>
        </Card>
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-3">
          <p className="text-sm text-muted">We'll email you a link to choose a new password.</p>
          <Field label="Email">
            {(p) => (
              <Input
                {...p}
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            )}
          </Field>
          <Button type="submit" variant="primary" loading={send.isPending}>
            Send reset link
          </Button>
          {send.isError && <ErrorNote>{message(send.error)}</ErrorNote>}
        </form>
      )}
      <Link to="/login" className="text-sm text-accent hover:underline">
        Back to sign in
      </Link>
    </Frame>
  );
}

export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [mismatch, setMismatch] = useState(false);
  const reset = useMutation({
    mutationFn: () =>
      api('/v1/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({ token, password }),
      }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setMismatch(password !== again);
    if (password === again) reset.mutate();
  };

  if (!token) {
    return (
      <Frame title="Reset your password">
        <ErrorNote>This link is incomplete. Open it straight from the email.</ErrorNote>
        <Link to="/forgot-password" className="text-sm text-accent hover:underline">
          Request a new link
        </Link>
      </Frame>
    );
  }
  return (
    <Frame title="Choose a new password">
      {reset.isSuccess ? (
        <>
          <Card className="flex gap-3 p-4 text-sm">
            <CheckCircle2 className="size-5 shrink-0 text-success" aria-hidden />
            <p>Your password was changed, and you were signed out on every device.</p>
          </Card>
          <Link to="/login" className={buttonClass('primary', 'md')}>
            Sign in
          </Link>
        </>
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-3">
          <Field label="New password" hint="At least 10 characters.">
            {(p) => (
              <Input
                {...p}
                type="password"
                required
                minLength={10}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
          <Field label="Repeat it">
            {(p) => (
              <Input
                {...p}
                type="password"
                required
                autoComplete="new-password"
                value={again}
                onChange={(e) => setAgain(e.target.value)}
              />
            )}
          </Field>
          <Button type="submit" variant="primary" loading={reset.isPending}>
            Change password
          </Button>
          {mismatch && <ErrorNote>The two passwords don't match.</ErrorNote>}
          {reset.isError && <ErrorNote>{message(reset.error)}</ErrorNote>}
          {reset.error instanceof ApiError && reset.error.body.code === 'TOKEN_INVALID' && (
            <Link to="/forgot-password" className="text-sm text-accent hover:underline">
              Request a new link
            </Link>
          )}
        </form>
      )}
    </Frame>
  );
}

export function VerifyEmailPage() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const status = useAuthStatus();
  const verify = useMutation({
    mutationFn: () =>
      api('/v1/auth/verify-email', { method: 'POST', body: JSON.stringify({ token }) }),
  });
  // Post once, even in React's development double-render.
  const started = useRef(false);
  useEffect(() => {
    if (token && !started.current) {
      started.current = true;
      verify.mutate();
    }
  }, [token, verify]);

  return (
    <Frame title="Confirm your email">
      {!token && <ErrorNote>This link is incomplete. Open it straight from the email.</ErrorNote>}
      {verify.isPending && <Spinner label="Confirming…" />}
      {verify.isSuccess && (
        <Card className="flex gap-3 p-4 text-sm">
          <CheckCircle2 className="size-5 shrink-0 text-success" aria-hidden />
          <p>Your email is confirmed. Items shared with this address now show up in Findr.</p>
        </Card>
      )}
      {verify.isError && (
        <ErrorNote>
          {message(verify.error)} You can send a new link from your account page.
        </ErrorNote>
      )}
      <Link
        to={status === 'signed-in' ? '/account' : '/login'}
        className={buttonClass('secondary', 'md')}
      >
        {status === 'signed-in' ? 'Go to your account' : 'Sign in'}
      </Link>
    </Frame>
  );
}
