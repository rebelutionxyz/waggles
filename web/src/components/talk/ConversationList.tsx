'use client';

import { useEffect, useState } from 'react';
import { useTalkData } from '@/lib/data/provider';
import { conversationTitle, initialsOf, talkTimeLabel, type TalkConversation, type TalkFollow } from '@/lib/contract';
import type { MessageFilter } from '@/lib/routes';
import styles from './ConversationList.module.css';

interface ConversationListProps {
  conversations: TalkConversation[];
  myBeeId: string | null;
  onSelect: (id: string) => void;
  /** TALK_STARTDM1 - a Following pick started (or re-used) a conversation; the parent opens it. */
  onStarted: (conversationId: string) => void;
  /** The Messages filter, from the URL (`?f=`). */
  filter: MessageFilter;
  onFilter: (f: MessageFilter) => void;
}

const FILTERS: { id: MessageFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'dm', label: 'DMs' },
  { id: 'group', label: 'Groups' },
  { id: 'following', label: 'Following' },
];

/** The Messages tab body: the filter row, then the conversation rows (or the Following people-picker). */
export function ConversationList({ conversations, myBeeId, onSelect, onStarted, filter, onFilter }: ConversationListProps) {
  const data = useTalkData();
  const [follows, setFollows] = useState<TalkFollow[] | null>(null);

  useEffect(() => {
    if (filter === 'following' && follows === null) {
      void data.listFollows().then(setFollows);
    }
  }, [filter, follows, data]);

  const shown = conversations.filter(
    (c) => filter === 'all' || (filter === 'dm' && c.kind === 'direct') || (filter === 'group' && c.kind === 'group'),
  );

  const pickFollow = async (beeId: string) => {
    const result = await data.startDirect(beeId);
    if (result.ok && result.conversationId) onStarted(result.conversationId);
  };

  return (
    <div className={styles.pane}>
      <div className={styles.tabs} role="tablist" aria-label="Filter conversations">
        {FILTERS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={filter === t.id}
            className={[styles.tab, filter === t.id ? styles.tabActive : ''].filter(Boolean).join(' ')}
            onClick={() => onFilter(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {filter === 'following' ? (
        <div className={styles.list}>
          {follows === null ? (
            <div className={styles.empty}>Loading...</div>
          ) : follows.length === 0 ? (
            <div className={styles.empty}>
              You&apos;re not following anyone yet. Follow Bees and they&apos;ll show up here to start a chat.
            </div>
          ) : (
            follows.map((f) => (
              <button key={f.beeId} type="button" className={styles.row} onClick={() => void pickFollow(f.beeId)}>
                <span className={styles.avatar} aria-hidden>
                  {initialsOf(f.handle)}
                </span>
                <span className={styles.body}>
                  <span className={styles.top}>
                    <span className={styles.name}>@{f.handle}</span>
                  </span>
                  {f.name && <span className={styles.preview}>{f.name}</span>}
                </span>
              </button>
            ))
          )}
        </div>
      ) : (
        <ConversationRows
          conversations={shown}
          myBeeId={myBeeId}
          onSelect={onSelect}
          emptyText={
            filter === 'dm'
              ? 'No direct messages yet. Tap + to start one.'
              : filter === 'group'
                ? 'No groups yet. Tap + to start one.'
                : 'No conversations yet. Tap + to start one.'
          }
        />
      )}
    </div>
  );
}

/** Conversation rows (also the Search tab's conversation results). */
export function ConversationRows({
  conversations,
  myBeeId,
  onSelect,
  emptyText,
}: {
  conversations: TalkConversation[];
  myBeeId: string | null;
  onSelect: (id: string) => void;
  emptyText: string;
}) {
  return (
    <div className={styles.list}>
      {conversations.length === 0 ? (
        <div className={styles.empty}>{emptyText}</div>
      ) : (
        conversations.map((c) => {
          const title = conversationTitle(c, myBeeId);
          return (
            <button key={c.id} type="button" className={styles.row} onClick={() => onSelect(c.id)}>
              <span className={styles.avatar} aria-hidden>
                {initialsOf(title.replace(/^@/, ''))}
              </span>
              <span className={styles.body}>
                <span className={styles.top}>
                  <span className={styles.name}>{title}</span>
                  <span className={styles.time}>{talkTimeLabel(c.lastMessageAt)}</span>
                </span>
                <span className={[styles.preview, c.lastMessagePreview ? '' : styles.previewEmpty].filter(Boolean).join(' ')}>
                  {c.muted ? '🔕 ' : ''}
                  {c.lastMessagePreview || 'Encrypted message'}
                </span>
              </span>
              {c.unread && <span className={styles.unreadDot} aria-label="Unread" />}
            </button>
          );
        })
      )}
    </div>
  );
}
