import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import sodium from 'react-native-libsodium';
import { getSupabase } from '@/lib/supabase';
import { useAuth } from '@/lib/auth';
import { useTheme } from '@/lib/theme';
import {
  PASSWORD_MIN_LENGTH,
  checkPwned,
  deriveSplitKeys,
  type SplitKeySodium,
} from '@/lib/splitKeyCore';
import {
  type HandleClient,
  HANDLE_TAKEN_MESSAGE,
  handleFormatError,
  isHandleTaken,
  normalizeHandle,
  saveHandle,
} from '@/lib/handle';

// WAGGLES_AUTH_EMAILPW1 — email + password, same as web and every astra. Supabase only ever
// receives authKey (split-key derivation, WAGGLES_SPLITKEY1), never the typed password, so the
// same email + password signs in on web and here.

type Mode = 'sign-in' | 'create' | 'forgot';

/** Optional web origin (e.g. https://waggles.example) the reset email should return to. */
const WEB_URL = (process.env.EXPO_PUBLIC_WAGGLES_WEB_URL ?? '').replace(/\/+$/, '');

function describe(e: unknown): string {
  if (!(e instanceof Error)) return 'Something went wrong. Try again.';
  if (/pwned|leaked|breach/i.test(e.message)) {
    return 'That password has appeared in a known data breach. Choose another.';
  }
  if (/weak|easy to guess|should contain/i.test(e.message)) {
    return 'That password is too easy to guess. Choose a longer or less common one.';
  }
  return e.message;
}

/** Let the busy spinner paint before the (synchronous, ~1s) key derivation blocks the JS thread. */
const nextFrame = () => new Promise<void>((r) => setTimeout(r, 60));

export default function SignIn() {
  const t = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { session } = useAuth();
  const [mode, setMode] = useState<Mode>('sign-in');

  // WAGGLES_LOGINLOOP1 — navigate only once AuthProvider actually holds the session.
  useEffect(() => {
    if (session) router.replace('/');
  }, [session, router]);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [handle, setHandle] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The exact password the breach warning was raised on, and the one the member chose to keep.
  const [breached, setBreached] = useState<string | null>(null);
  const [acceptedBreach, setAcceptedBreach] = useState<string | null>(null);

  function switchMode(next: Mode) {
    setMode(next);
    setErr(null);
    setNotice(null);
    setBreached(null);
  }

  /** After a session exists, write a handle chosen at sign-up that could not be written earlier. */
  async function applyPendingHandle() {
    try {
      const sb = getSupabase();
      const { data } = await sb.auth.getUser();
      const pending = data.user?.user_metadata?.handle;
      if (data.user && typeof pending === 'string' && !handleFormatError(pending)) {
        await saveHandle(sb as unknown as HandleClient, data.user.id, pending);
      }
    } catch {
      /* the account works with its default username; the member can change it later */
    }
  }

  async function submit() {
    setErr(null);
    setNotice(null);
    setBusy(true);
    try {
      const sb = getSupabase();
      if (mode === 'forgot') {
        // The new password has to be split on a device, so the link returns to the web reset page
        // when a web origin is configured, else to the project's own Site URL.
        const { error } = await sb.auth.resetPasswordForEmail(
          email.trim(),
          WEB_URL ? { redirectTo: `${WEB_URL}/reset` } : undefined,
        );
        if (error) throw new Error(error.message);
        setNotice('Check your email for a reset link.');
        return;
      }
      if (mode === 'create') {
        const chosen = normalizeHandle(handle);
        const bad = handleFormatError(chosen);
        if (bad) throw new Error(bad);
        if (await isHandleTaken(sb as unknown as HandleClient, chosen)) throw new Error(HANDLE_TAKEN_MESSAGE);
        if (password.length < PASSWORD_MIN_LENGTH) {
          throw new Error(`Use at least ${PASSWORD_MIN_LENGTH} characters for a password.`);
        }
        if (acceptedBreach !== password && (await checkPwned(password)) === 'pwned') {
          setBreached(password);
          return;
        }
        await nextFrame();
        const keys = deriveSplitKeys(sodium as unknown as SplitKeySodium, email, password);
        // The chosen handle rides in user_metadata so it can still be applied if email
        // confirmation delays the first session.
        const { error } = await sb.auth.signUp({
          email: email.trim(),
          password: keys.authKey,
          options: { data: { handle: chosen } },
        });
        if (error) throw new Error(error.message);
        const { data } = await sb.auth.getSession();
        if (data.session) await applyPendingHandle();
        else setNotice('Account created. Confirm your email, then sign in.');
        // With a session, navigation is handled by the session effect above.
        return;
      }
      await nextFrame();
      const keys = deriveSplitKeys(sodium as unknown as SplitKeySodium, email, password);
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
    } catch (e) {
      setErr(describe(e));
    } finally {
      setBusy(false);
    }
  }

  const showBreach = breached !== null && breached === password;
  const long = password.length >= PASSWORD_MIN_LENGTH;
  const title = mode === 'create' ? 'Create account' : mode === 'forgot' ? 'Reset password' : 'Sign in';
  const cta = mode === 'create' ? 'Create account' : mode === 'forgot' ? 'Send reset link' : 'Sign in';

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      style={{ flex: 1, backgroundColor: t.bg }}
    >
      <ScrollView
        contentContainerStyle={{ padding: 24, paddingTop: insets.top + 64, gap: 16 }}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={{ fontSize: 30, fontWeight: '800', color: t.text }}>{title}</Text>
        <Text style={{ fontSize: 15, color: t.textDim, lineHeight: 22 }}>
          {mode === 'forgot'
            ? 'We email you a link to set a new password.'
            : 'Email and password, the same as on the web.'}
        </Text>

        {mode === 'create' ? (
          <TextInput
            value={handle}
            onChangeText={setHandle}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="username"
            maxLength={31}
            placeholder="Username"
            placeholderTextColor={t.textDim}
            style={inputStyle(t)}
          />
        ) : null}

        <TextInput
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="email"
          keyboardType="email-address"
          placeholder="you@example.com"
          placeholderTextColor={t.textDim}
          style={inputStyle(t)}
        />

        {mode !== 'forgot' ? (
          <TextInput
            value={password}
            onChangeText={setPassword}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete={mode === 'create' ? 'new-password' : 'current-password'}
            secureTextEntry
            placeholder="Password"
            placeholderTextColor={t.textDim}
            style={inputStyle(t)}
          />
        ) : null}

        {mode === 'create' ? (
          <View style={{ gap: 4 }} accessibilityLabel="Password checklist">
            <Text style={{ color: long ? t.text : t.textDim }}>
              {long ? '✓' : '○'} At least {PASSWORD_MIN_LENGTH} characters
            </Text>
            <Text style={{ color: showBreach ? t.danger : t.textDim }}>
              {showBreach
                ? '✗ Found in a known data breach'
                : '○ Not in a known data breach (checked when you create the account)'}
            </Text>
          </View>
        ) : null}

        {showBreach ? (
          <View style={{ gap: 8 }}>
            <Text style={{ color: t.danger }}>
              This password has appeared in a known data breach. Choose another, or use it anyway if you
              are sure.
            </Text>
            <View style={{ flexDirection: 'row', gap: 16 }}>
              <Pressable
                onPress={() => {
                  setPassword('');
                  setBreached(null);
                }}
              >
                <Text style={{ color: t.text, fontWeight: '700' }}>Choose another</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  setAcceptedBreach(password);
                  setBreached(null);
                }}
              >
                <Text style={{ color: t.textDim }}>Use it anyway</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {err ? <Text style={{ color: t.danger }}>{err}</Text> : null}
        {notice ? <Text style={{ color: t.text }}>{notice}</Text> : null}

        <Pressable
          onPress={submit}
          disabled={busy}
          style={{
            backgroundColor: t.accent,
            borderRadius: 14,
            paddingVertical: 16,
            alignItems: 'center',
            opacity: busy ? 0.6 : 1,
            marginTop: 4,
          }}
        >
          {busy ? (
            <ActivityIndicator color={t.accentInk} />
          ) : (
            <Text style={{ color: t.accentInk, fontWeight: '800', fontSize: 16 }}>{cta}</Text>
          )}
        </Pressable>

        <View style={{ alignItems: 'center', gap: 4 }}>
          {mode !== 'sign-in' ? (
            <Pressable onPress={() => switchMode('sign-in')} style={{ paddingVertical: 8 }}>
              <Text style={{ color: t.textDim }}>Sign in instead</Text>
            </Pressable>
          ) : null}
          {mode !== 'create' ? (
            <Pressable onPress={() => switchMode('create')} style={{ paddingVertical: 8 }}>
              <Text style={{ color: t.textDim }}>Create an account</Text>
            </Pressable>
          ) : null}
          {mode !== 'forgot' ? (
            <Pressable onPress={() => switchMode('forgot')} style={{ paddingVertical: 8 }}>
              <Text style={{ color: t.textDim }}>Forgot password?</Text>
            </Pressable>
          ) : null}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function inputStyle(t: ReturnType<typeof useTheme>) {
  return {
    backgroundColor: t.surface,
    borderColor: t.border,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 14,
    color: t.text,
    fontSize: 16,
  } as const;
}
