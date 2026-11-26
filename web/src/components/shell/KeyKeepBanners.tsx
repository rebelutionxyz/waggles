'use client';

/* TALK_KEYKEEP1 parity (WAGGLES_KEYKEEP1, web). Ported from REBELUTION.talk.
 *
 * Two dismissable banners, mounted once in TalkShell above the content:
 *  - LostKeyNotice: this browser lost its local key but the Bee already has
 *    device keys on the server. The new key is already minted (new messages
 *    work); this only tells the Bee what happened. Dismiss is stored in IDB.
 *  - AddToHomeBanner: iPhone Safari (not yet installed) gets the Share ->
 *    Add to Home Screen steps; Chromium gets the beforeinstallprompt button.
 *    Installed/standalone renders nothing.
 */

import { useEffect, useState } from 'react';
import { useSession } from '@/lib/auth';
import { LOST_KEY_EVENT, dismissLostKeyNotice, getLostKeyNotice } from '@/lib/e2ee';
import { isIosOutsideHomeScreen } from '@/lib/web-push';

const A2HS_DISMISS_KEY = 'waggles_a2hs_dismissed';

const bar: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  borderBottom: '1px solid var(--hairline)',
  padding: '9px 14px',
  color: 'var(--body)',
  fontSize: 13,
};
const actions: React.CSSProperties = { display: 'flex', gap: 10, flexShrink: 0 };
const button: React.CSSProperties = {
  background: 'transparent',
  color: 'var(--body)',
  fontSize: 13,
  cursor: 'pointer',
};

export function KeyKeepBanners() {
  return (
    <>
      <LostKeyNotice />
      <AddToHomeBanner />
    </>
  );
}

function LostKeyNotice() {
  const session = useSession();
  const beeId = session.signedIn ? session.beeId : null;
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!beeId) {
      setVisible(false);
      return;
    }
    let cancelled = false;
    void getLostKeyNotice(beeId).then((at) => {
      if (!cancelled) setVisible(at !== null);
    });
    const onLost = (e: Event) => {
      const detail = (e as CustomEvent<{ beeId: string }>).detail;
      if (detail?.beeId === beeId) setVisible(true);
    };
    window.addEventListener(LOST_KEY_EVENT, onLost);
    return () => {
      cancelled = true;
      window.removeEventListener(LOST_KEY_EVENT, onLost);
    };
  }, [beeId]);

  if (!visible || !beeId) return null;

  const dismiss = () => {
    void dismissLostKeyNotice(beeId);
    setVisible(false);
  };

  return (
    <div style={bar} role="status">
      <span>
        This device lost its saved key. Your other devices will share your messages automatically when they open Waggles.
      </span>
      <div style={actions}>
        <button type="button" style={button} onClick={dismiss}>
          OK
        </button>
      </div>
    </div>
  );
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return window.matchMedia?.('(display-mode: standalone)').matches || nav.standalone === true;
}

function AddToHomeBanner() {
  const session = useSession();
  const [mode, setMode] = useState<'hidden' | 'ios' | 'install'>('hidden');
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    if (!session.ready || !session.signedIn) {
      setMode('hidden');
      return;
    }
    if (isStandalone()) {
      setMode('hidden');
      return;
    }
    let dismissed = false;
    try {
      dismissed = window.localStorage.getItem(A2HS_DISMISS_KEY) === '1';
    } catch {
      /* blocked storage — treat as not dismissed */
    }
    if (dismissed) {
      setMode('hidden');
      return;
    }
    if (isIosOutsideHomeScreen()) {
      setMode('ios');
      return;
    }
    const onPrompt = (e: Event) => {
      e.preventDefault(); // hold the native prompt until the Bee taps our button
      setDeferred(e as BeforeInstallPromptEvent);
      setMode('install');
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    return () => window.removeEventListener('beforeinstallprompt', onPrompt);
  }, [session.ready, session.signedIn]);

  if (mode === 'hidden') return null;

  const dismiss = () => {
    try {
      window.localStorage.setItem(A2HS_DISMISS_KEY, '1');
    } catch {
      /* best-effort */
    }
    setMode('hidden');
  };

  const install = async () => {
    if (!deferred) return;
    await deferred.prompt();
    await deferred.userChoice;
    setDeferred(null);
    setMode('hidden');
  };

  if (mode === 'ios') {
    return (
      <div style={bar} role="status">
        <span>Add Waggles to your Home Screen so it keeps your keys and can notify you: tap Share, then Add to Home Screen.</span>
        <div style={actions}>
          <button type="button" style={button} onClick={dismiss}>
            Not now
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={bar} role="status">
      <span>Install Waggles so it keeps your keys and can notify you.</span>
      <div style={actions}>
        <button type="button" style={button} onClick={() => void install()}>
          Install app
        </button>
        <button type="button" style={button} onClick={dismiss}>
          Not now
        </button>
      </div>
    </div>
  );
}
