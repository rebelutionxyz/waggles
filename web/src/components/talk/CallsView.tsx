'use client';

/* WAGGLES TOOLBAR (ported from TALK_TOOLBAR1) - the Calls tab. Two parts:
     1. DIAL BY @USERNAME - an exact-handle box (the same lookup NewMessage uses: never fuzzy, a wrong handle
        is an honest "not found"). It finds-or-starts the 1:1 conversation and starts an audio or video call
        through CallProvider.startCall - the existing E2EE path, unchanged. A device that cannot derive the
        call key REFUSES (startCall throws) and the refusal is shown verbatim, never a silent fallback.
     2. HISTORY - outgoing and incoming calls (lib/call-history.ts). Missed calls are not listed (no
        notifications table on this backend). Each row with a known conversation has call-back buttons. */

import { useEffect, useState } from 'react';
import { Phone, PhoneIncoming, PhoneOutgoing, Video } from 'lucide-react';
import { useTalkData } from '@/lib/data/provider';
import { conversationTitle, talkTimeLabel, type TalkConversation } from '@/lib/contract';
import { listCallHistory, type CallHistoryEntry } from '@/lib/call-history';
import { useCall } from './CallProvider';
import styles from './CallsView.module.css';

const DIRECTION_LABEL: Record<CallHistoryEntry['direction'], string> = {
  outgoing: 'Outgoing',
  incoming: 'Incoming',
};

export function CallsView({ conversations, myBeeId }: { conversations: TalkConversation[]; myBeeId: string | null }) {
  const data = useTalkData();
  const call = useCall();
  const [history, setHistory] = useState<CallHistoryEntry[] | null>(null);
  const [handle, setHandle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void listCallHistory(myBeeId).then((rows) => {
      if (live) setHistory(rows);
    });
    return () => {
      live = false;
    };
  }, [myBeeId]);

  const place = async (conversationId: string, video: boolean, peerName: string, group: boolean) => {
    setError(null);
    setBusy(true);
    try {
      await call.startCall(conversationId, video, peerName, group);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start that call.');
    } finally {
      setBusy(false);
    }
  };

  const dial = async (video: boolean) => {
    const clean = handle.trim().replace(/^@/, '');
    if (!clean || busy) return;
    setError(null);
    setBusy(true);
    try {
      const bee = await data.findBeeByHandle(clean);
      if (!bee) {
        setError(`No one found at @${clean}.`);
        return;
      }
      const result = await data.startDirect(bee.beeId);
      if (!result.ok || !result.conversationId) {
        setError(result.reason ?? 'Could not reach that Bee.');
        return;
      }
      await call.startCall(result.conversationId, video, `@${clean}`, false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start that call.');
    } finally {
      setBusy(false);
    }
  };

  const byId = new Map(conversations.map((c) => [c.id, c]));

  return (
    <div className={styles.wrap} data-testid="talk-calls">
      <form
        className={styles.dial}
        onSubmit={(e) => {
          e.preventDefault();
          void dial(false);
        }}
      >
        <input
          className={styles.input}
          type="text"
          inputMode="text"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="@username to call"
          value={handle}
          disabled={busy || call.inCall}
          onChange={(e) => setHandle(e.target.value)}
          aria-label="Call a Bee by @username"
        />
        <button
          type="submit"
          className={styles.callBtn}
          disabled={!handle.trim() || busy || call.inCall}
          aria-label="Start an audio call"
          title="Audio call"
        >
          <Phone size={16} aria-hidden="true" />
          <span>Audio</span>
        </button>
        <button
          type="button"
          className={styles.callBtn}
          disabled={!handle.trim() || busy || call.inCall}
          onClick={() => void dial(true)}
          aria-label="Start a video call"
          title="Video call"
        >
          <Video size={16} aria-hidden="true" />
          <span>Video</span>
        </button>
      </form>
      <p className={styles.note}>Calls are end-to-end encrypted. A device that is still linking will not place one.</p>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}

      {history === null ? (
        <div className={styles.empty}>Loading...</div>
      ) : history.length === 0 ? (
        <div className={styles.empty}>No calls yet.</div>
      ) : (
        <ul className={styles.list}>
          {history.map((h) => {
            const conv = h.conversationId ? byId.get(h.conversationId) : undefined;
            const name = conv ? conversationTitle(conv, myBeeId) : 'Unknown';
            const Icon = h.direction === 'incoming' ? PhoneIncoming : PhoneOutgoing;
            return (
              <li key={`${h.roomId}-${h.direction}-${h.at}`} className={styles.row} data-direction={h.direction}>
                <Icon size={18} className={styles.dirIcon} aria-hidden="true" />
                <span className={styles.body}>
                  <span className={styles.name}>{name}</span>
                  <span className={styles.meta}>
                    {DIRECTION_LABEL[h.direction]} · {h.video ? 'Video' : 'Audio'} · {talkTimeLabel(h.at)}
                  </span>
                </span>
                {conv && (
                  <span className={styles.actions}>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      disabled={busy || call.inCall}
                      aria-label={`Audio call ${name}`}
                      onClick={() => void place(conv.id, false, name, conv.kind === 'group')}
                    >
                      <Phone size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      disabled={busy || call.inCall}
                      aria-label={`Video call ${name}`}
                      onClick={() => void place(conv.id, true, name, conv.kind === 'group')}
                    >
                      <Video size={16} aria-hidden="true" />
                    </button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
