'use client';

/*
 * Waggles' OWN auth forms (WAGGLES_F3).
 *
 * These replace `SignInForm`, `NewPasswordForm` and `AuthGate`, which the
 * constellation build imported from `@honeycomb/shell`. The fork REPLACES that
 * package outright (WAGGLES_FORK_PLAN v0.2): it is a private workspace package,
 * so a self-hoster cloning this repo could not install it, and a messenger whose
 * sign-in screen cannot be built from its own source is not self-hostable in any
 * meaningful sense.
 *
 * Same PROP CONTRACTS as the components they replace, so the four call sites
 * (`SignInScreen`, `Door`, `ResetScreen`, `ProfilePanel`) are untouched:
 *   SignInForm      { onSignedIn }
 *   NewPasswordForm { onDone }
 *   AuthGate        { session, reason, onSignedIn, children }
 *
 * Email + password, both co-equal and permanent (AUTH_METHOD): sign in, create
 * an account, or ask for a reset link. No magic-link-only path, which is what
 * `Door` used to hand-roll before it mounted the shared form.
 *
 * Every call goes through `getBrowserClient()` — the fork's own project, its own
 * auth realm, supabase-js default (origin-scoped) session storage. There is no
 * cross-domain cookie and no shared account set.
 */

import { type ReactNode, useState } from 'react';
import { getBrowserClient } from '@/lib/supabase/client';
import { PASSWORD_MIN_LENGTH, checkPwned, deriveSplitKeys, setSessionEncKey } from '@/lib/splitKey';
import { syncAfterSignIn, syncIdentityBackup } from '@/lib/keyBackup';
import {
  type HandleClient,
  HANDLE_TAKEN_MESSAGE,
  handleFormatError,
  isHandleTaken,
  normalizeHandle,
  saveHandle,
} from '@/lib/handle';

/** Best-effort identity backup step. Never blocks sign-in: a failure only leaves the backup stale. */
async function backupStep(run: (uid: string) => Promise<unknown>): Promise<void> {
  try {
    const { data } = await getBrowserClient().auth.getSession();
    const uid = data.session?.user.id;
    if (uid) await run(uid);
  } catch {
    /* the sign-in itself succeeded; the backup is retried on the next sign-in or reset */
  }
}

type Mode = 'sign-in' | 'create' | 'forgot';

function describe(e: unknown): string {
  if (!(e instanceof Error)) return 'Something went wrong. Try again.';
  // Server-side weak/leaked-password rejections, in plain words.
  if (/pwned|leaked|breach/i.test(e.message)) {
    return 'That password has appeared in a known data breach. Choose another.';
  }
  if (/weak|easy to guess|should contain/i.test(e.message)) {
    return 'That password is too easy to guess. Choose a longer or less common one.';
  }
  return e.message;
}

/** Live password checklist for the create-account form. */
function PasswordChecklist({ password, breached }: { password: string; breached: boolean }) {
  const long = password.length >= PASSWORD_MIN_LENGTH;
  return (
    <ul className="waggle-auth-checklist" aria-label="Password checklist">
      <li>
        {long ? '✓' : '○'} At least {PASSWORD_MIN_LENGTH} characters
      </li>
      <li>{breached ? '✗ Found in a known data breach' : '○ Not in a known data breach (checked when you create the account)'}</li>
    </ul>
  );
}

/** After a session exists, write a handle chosen at sign-up that could not be written earlier. */
async function applyPendingHandle(): Promise<void> {
  try {
    const sb = getBrowserClient();
    const { data } = await sb.auth.getUser();
    const pending = data.user?.user_metadata?.handle;
    if (data.user && typeof pending === 'string' && !handleFormatError(pending)) {
      await saveHandle(sb as unknown as HandleClient, data.user.id, pending);
    }
  } catch {
    /* the account works with its default username; the member can change it later */
  }
}

/**
 * Breached-password notice (OWNER_RULING_PWRULES_20261127 2a). A breach is a warning the member
 * can override, not a block. Shown only for the exact password it was raised on.
 */
function BreachWarning({ onChoose, onUse }: { onChoose: () => void; onUse: () => void }) {
  return (
    <div className="waggle-auth-notice" role="alert">
      <p>
        This password has appeared in a known data breach. Choose another, or use it anyway if you are sure.
      </p>
      <button type="button" onClick={onChoose}>
        Choose another
      </button>
      <button type="button" onClick={onUse}>
        Use it anyway
      </button>
    </div>
  );
}

export function SignInForm({ onSignedIn }: { onSignedIn?: () => void }) {
  const [mode, setMode] = useState<Mode>('sign-in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [handle, setHandle] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The exact password the member raised the breach warning on, and the one they chose to keep.
  const [breached, setBreached] = useState<string | null>(null);
  const [acceptedBreach, setAcceptedBreach] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setNotice(null);
    setBusy(true);
    try {
      const sb = getBrowserClient();
      if (mode === 'forgot') {
        const { error } = await sb.auth.resetPasswordForEmail(email.trim(), {
          redirectTo: `${window.location.origin}/reset`,
        });
        if (error) throw new Error(error.message);
        setNotice('Check your email for a reset link.');
        return;
      }
      if (mode === 'create') {
        const chosen = normalizeHandle(handle);
        const bad = handleFormatError(chosen);
        if (bad) throw new Error(bad);
        if (await isHandleTaken(sb as unknown as HandleClient, chosen)) throw new Error(HANDLE_TAKEN_MESSAGE);
        // WAGGLES_SPLITKEY1: Supabase only ever receives authKey, never the password.
        if (acceptedBreach !== password && (await checkPwned(password)) === 'pwned') {
          setBreached(password);
          return;
        }
        const keys = await deriveSplitKeys(email, password);
        setSessionEncKey(keys.encKey);
        // The chosen handle rides in user_metadata so it can still be applied if email
        // confirmation delays the first session.
        const { error } = await sb.auth.signUp({
          email: email.trim(),
          password: keys.authKey,
          options: { data: { handle: chosen } },
        });
        if (error) throw new Error(error.message);
        // Whether a session exists now depends on the project's email-confirm
        // setting, so say what is true rather than guessing.
        const { data } = await sb.auth.getSession();
        if (data.session) {
          await applyPendingHandle();
          await backupStep(syncAfterSignIn);
          onSignedIn?.();
        }
        else setNotice('Account created. Confirm your email, then sign in.');
        return;
      }
      // WAGGLES_SPLITKEY1: derive on the device and send only authKey.
      const keys = await deriveSplitKeys(email, password);
      setSessionEncKey(keys.encKey);
      const { error } = await sb.auth.signInWithPassword({ email: email.trim(), password: keys.authKey });
      if (error) {
        // D5a: accounts created before the split cannot sign in with the old password.
        const invalid = /invalid login/i.test(error.message);
        throw new Error(
          invalid
            ? 'Wrong email or password. If you signed up before this update, use Forgot password once to set a new one.'
            : error.message,
        );
      }
      await applyPendingHandle();
      await backupStep(syncAfterSignIn);
      onSignedIn?.();
    } catch (e2) {
      setErr(describe(e2));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="waggle-auth">
      {mode === 'create' && (
        <label>
          <span>Username</span>
          <input
            type="text"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            required
            maxLength={31}
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
          />
        </label>
      )}
      <label>
        <span>Email</span>
        <input
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>

      {mode !== 'forgot' && (
        <label>
          <span>Password</span>
          <input
            type="password"
            autoComplete={mode === 'create' ? 'new-password' : 'current-password'}
            required
            minLength={PASSWORD_MIN_LENGTH}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
      )}

      {mode === 'create' && <PasswordChecklist password={password} breached={breached !== null && breached === password} />}
      {breached !== null && breached === password && (
        <BreachWarning
          onChoose={() => {
            setPassword('');
            setBreached(null);
          }}
          onUse={() => {
            setAcceptedBreach(password);
            setBreached(null);
          }}
        />
      )}
      {err && <p className="waggle-auth-error">{err}</p>}
      {notice && <p className="waggle-auth-notice">{notice}</p>}

      <button type="submit" disabled={busy}>
        {busy
          ? 'Working…'
          : mode === 'create'
            ? 'Create account'
            : mode === 'forgot'
              ? 'Send reset link'
              : 'Sign in'}
      </button>

      <div className="waggle-auth-switch">
        {mode !== 'sign-in' && (
          <button type="button" onClick={() => setMode('sign-in')}>
            Sign in instead
          </button>
        )}
        {mode !== 'create' && (
          <button type="button" onClick={() => setMode('create')}>
            Create an account
          </button>
        )}
        {mode !== 'forgot' && (
          <button type="button" onClick={() => setMode('forgot')}>
            Forgot password?
          </button>
        )}
      </div>
    </form>
  );
}

export function NewPasswordForm({ onDone }: { onDone?: () => void }) {
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [breached, setBreached] = useState<string | null>(null);
  const [acceptedBreach, setAcceptedBreach] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    if (password !== again) {
      setErr('Those two passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      // The recovery link gives supabase-js a session before this mounts, so
      // updateUser is authenticated as the account being recovered.
      const sb = getBrowserClient();
      const { data } = await sb.auth.getSession();
      const email = data.session?.user.email;
      if (!email) throw new Error('This reset link has expired. Request a new one.');
      if (acceptedBreach !== password && (await checkPwned(password)) === 'pwned') {
        setBreached(password);
        return;
      }
      // WAGGLES_SPLITKEY1: the new password is split on the device; Supabase gets authKey only.
      const keys = await deriveSplitKeys(email, password);
      setSessionEncKey(keys.encKey);
      const { error } = await sb.auth.updateUser({ password: keys.authKey });
      if (error) throw new Error(error.message);
      // Re-seal the identity backup under the NEW encKey so it stays openable after the change.
      await backupStep(syncIdentityBackup);
      onDone?.();
    } catch (e2) {
      setErr(describe(e2));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="waggle-auth">
      <label>
        <span>New password</span>
        <input
          type="password"
          autoComplete="new-password"
          required
          minLength={PASSWORD_MIN_LENGTH}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <label>
        <span>New password again</span>
        <input
          type="password"
          autoComplete="new-password"
          required
          minLength={PASSWORD_MIN_LENGTH}
          value={again}
          onChange={(e) => setAgain(e.target.value)}
        />
      </label>
      {breached !== null && breached === password && (
        <BreachWarning
          onChoose={() => {
            setPassword('');
            setAgain('');
            setBreached(null);
          }}
          onUse={() => {
            setAcceptedBreach(password);
            setBreached(null);
          }}
        />
      )}
      {err && <p className="waggle-auth-error">{err}</p>}
      <button type="submit" disabled={busy}>
        {busy ? 'Saving…' : 'Set password'}
      </button>
    </form>
  );
}

/**
 * AUTH_RESET1 — the "Send a new link" form on /reset when the recovery link is
 * invalid, expired, or already used. Sends the same request as SignInForm's
 * "Forgot password?" flow, pinned to `<origin>/reset` so the next link returns
 * the member to this page rather than the Supabase Site URL.
 */
export function RecoveryLinkForm() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const { error } = await getBrowserClient().auth.resetPasswordForEmail(email.trim(), {
        redirectTo: `${window.location.origin}/reset`,
      });
      if (error) throw new Error(error.message);
      setSent(true);
    } catch (e2) {
      setErr(describe(e2));
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <p className="waggle-auth-notice">
        If that address has an account, a new reset link is on its way. Check your email.
      </p>
    );
  }

  return (
    <form onSubmit={submit} className="waggle-auth">
      <label>
        <span>Email</span>
        <input
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      {err && <p className="waggle-auth-error">{err}</p>}
      <button type="submit" disabled={busy}>
        {busy ? 'Working…' : 'Send a new link'}
      </button>
    </form>
  );
}

/**
 * Renders `children` when signed in, and the sign-in form when not.
 *
 * `session` is accepted for call-site compatibility with the component this
 * replaces. It is only consulted as a hint: the real answer comes from
 * supabase-js, so a stale prop cannot wrongly reveal a signed-in view.
 */
export function AuthGate({
  session,
  reason,
  onSignedIn,
  children,
}: {
  session?: { status?: string };
  reason?: string;
  onSignedIn?: () => void;
  children?: ReactNode;
}) {
  const [signedIn, setSignedIn] = useState(session?.status === 'signed-in');

  if (signedIn) return <>{children}</>;

  return (
    <div className="waggle-auth-gate">
      {reason && <p className="waggle-auth-reason">{reason}</p>}
      <SignInForm
        onSignedIn={() => {
          setSignedIn(true);
          onSignedIn?.();
        }}
      />
    </div>
  );
}
