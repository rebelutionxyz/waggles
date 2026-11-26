'use client';

/* WEBPUSH1 — "message alerts" control. Subscribes ONLY when the bee taps it.
 * Mounted in the profile drawer, signed-in only. Square, no white boxes. */

import { useEffect, useState } from 'react';
import {
  currentWebPushSubscribed,
  enableWebPush,
  isIosOutsideHomeScreen,
  webPushSupported,
  type WebPushResult,
} from '@/lib/web-push';

const MESSAGES: Record<WebPushResult, string> = {
  ok: 'Message alerts are on for this browser.',
  unsupported: 'This browser cannot send message alerts.',
  'ios-needs-home-screen': 'On iPhone, Safari needs Add to Home Screen before alerts work.',
  'no-key': 'Message alerts are not configured on this instance.',
  denied: 'Notifications are blocked for this site. Allow them in browser settings.',
  error: 'Could not turn on message alerts. Try again.',
};

export function WebPushToggle() {
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [ios, setIos] = useState(false);

  useEffect(() => {
    setIos(isIosOutsideHomeScreen());
    void currentWebPushSubscribed().then(setSubscribed);
  }, []);

  if (!webPushSupported() && !ios) return null;

  async function onTap() {
    setBusy(true);
    setNote(null);
    const result = await enableWebPush();
    setBusy(false);
    if (result === 'ok') setSubscribed(true);
    setNote(MESSAGES[result]);
  }

  return (
    <div style={{ borderTop: '1px solid var(--hairline)', padding: '9px 10px' }}>
      {subscribed ? (
        <div style={{ color: 'var(--body)', fontSize: 13 }}>{MESSAGES.ok}</div>
      ) : (
        <button
          type="button"
          onClick={() => void onTap()}
          disabled={busy || ios}
          style={{
            display: 'block',
            width: '100%',
            textAlign: 'left',
            color: 'var(--body)',
            fontSize: 13,
            background: 'transparent',
            cursor: busy || ios ? 'default' : 'pointer',
          }}
        >
          {busy ? 'Turning on message alerts…' : 'Turn on message alerts'}
        </button>
      )}
      {ios && !subscribed && (
        <div style={{ color: 'var(--body)', fontSize: 12, marginTop: 6 }}>{MESSAGES['ios-needs-home-screen']}</div>
      )}
      {note && !subscribed && (
        <div style={{ color: 'var(--body)', fontSize: 12, marginTop: 6 }}>{note}</div>
      )}
    </div>
  );
}
