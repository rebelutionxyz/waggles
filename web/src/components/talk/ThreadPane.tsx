'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTalkData } from '@/lib/data/provider';
import { conversationTitle, talkTimeLabel, type TalkConversation, type TalkMessage } from '@/lib/contract';
import { MessageBubble } from './MessageBubble';
import { Composer } from './Composer';
import { ThreadHeader } from './ThreadHeader';
import styles from './ThreadPane.module.css';

interface ThreadPaneProps {
  conversation: TalkConversation | null;
  myBeeId: string | null;
  /** TALK_GROUPS1: mute/disappearing/group-membership changes live on the
      conversation, not the message list - ask the parent (which owns the
      conversation list) to re-fetch it. */
  onConversationChanged: () => void;
  /** WAGGLES TOOLBAR: an open conversation is full width (TalkHome shows no list beside it) - this is the
      only way back to the Messages tab, so it renders in every
      branch below rather than living inside ThreadHeader, which several of
      those branches don't reach. */
  onBack: () => void;
}

/**
 * Right pane. No conversation selected -> the picker prompt. A conversation
 * with no messages yet -> the SHELL v1.5 HOME state (centered greeting +
 * composer). Any conversation with messages -> the thread: header, then the
 * docked composer, then the message list newest-first (TALK_COMPOSER_TOP1).
 * Sending the first message flips a thread from the HOME state to the docked state.
 */
export function ThreadPane({ conversation, myBeeId, onConversationChanged, onBack }: ThreadPaneProps) {
  const data = useTalkData();
  const [messages, setMessages] = useState<TalkMessage[] | null>(null);
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(new Set());
  // Calls are F6 in the fork (WAGGLES_FORK_PLAN v0.2: v1 MVP is E2EE 1:1
  // text), so there is no missed-call rail in this timeline.

  const backBtn = (
    <button type="button" className={styles.backBtn} onClick={onBack} aria-label="Back to conversations">
      ← Conversations
    </button>
  );

  const reload = () => {
    if (!conversation) return;
    void data.listMessages(conversation.id).then(setMessages);
    void data.listPins(conversation.id).then((rows) => setPinnedIds(new Set(rows.map((r) => r.messageId))));
  };

  useEffect(() => {
    if (!conversation) {
      setMessages(null);
      setPinnedIds(new Set());
      return;
    }
    let live = true;
    setMessages(null);
    void data.listMessages(conversation.id).then((rows) => {
      if (live) setMessages(rows);
    });
    void data.listPins(conversation.id).then((rows) => {
      if (live) setPinnedIds(new Set(rows.map((r) => r.messageId)));
    });
    return () => {
      live = false;
    };
  }, [conversation, myBeeId, data]);

  // TALK_COMPOSER_TOP1 (mirrored): thread order is header, composer, then the message list with the
  // NEWEST message first, directly under the composer. The list is the only scroll container; its scroll
  // anchor is the top (scrollTop 0 = newest). Open and own-send pin to the top. An incoming message only
  // shifts the view while the reader is near the top; otherwise the reader's place is held (scrollTop
  // compensated by the height the new bubble added above it) and a "new messages" button jumps back up.
  const messagesRef = useRef<HTMLDivElement>(null);
  const atTopRef = useRef(true);
  const forceTopRef = useRef(false);
  const seenCountRef = useRef(0);
  const prevHeightRef = useRef(0);
  const [unseenCount, setUnseenCount] = useState(0);
  const threadId = conversation?.id ?? null;
  useLayoutEffect(() => {
    atTopRef.current = true;
    forceTopRef.current = true;
    seenCountRef.current = 0;
    setUnseenCount(0);
  }, [threadId]);
  useLayoutEffect(() => {
    const el = messagesRef.current;
    if (!el) return;
    const count = messages?.length ?? 0;
    const added = Math.max(0, count - seenCountRef.current);
    seenCountRef.current = count;
    // Height the list gained since the last commit. New messages land above the reader's place
    // (newest first), so that height is what the reader's scroll position has to absorb.
    const grew = el.scrollHeight - prevHeightRef.current;
    prevHeightRef.current = el.scrollHeight;
    if (forceTopRef.current || atTopRef.current) {
      el.scrollTop = 0;
      forceTopRef.current = false;
      setUnseenCount(0);
    } else if (added > 0) {
      el.scrollTop += grew;
      setUnseenCount((n) => n + added);
    }
  }, [messages, threadId]);
  const jumpToTop = () => {
    const el = messagesRef.current;
    if (el) el.scrollTop = 0;
    atTopRef.current = true;
    setUnseenCount(0);
  };

  if (!conversation) {
    return (
      <div className={styles.pane}>
        {backBtn}
        <div className={styles.pickerWrap}>Pick a conversation, or start one from the Manual.</div>
      </div>
    );
  }

  const jumpTo = (messageId: string) => {
    const el = document.getElementById(`msg-${messageId}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  if (messages === null) {
    // TALK_NEWDM1: this loading window (between selecting/starting a
    // conversation and listMessages() resolving) rendered NO composer at
    // all - the exact "no message box" / "something wrong after adding
    // user" the owner hit, since every conversation switch (including the
    // New DM -> conversation transition) passes through here. Docked
    // composer + an empty .messages spacer keep this frame the same shape
    // as the populated state below, so nothing visibly jumps once messages
    // load in.
    return (
      <div className={styles.pane}>
        {backBtn}
        <ThreadHeader
          conversation={conversation}
          myBeeId={myBeeId}
          messages={[]}
          onJumpTo={jumpTo}
          onConversationChanged={onConversationChanged}
        />
        <Composer
          conversationId={conversation.id}
          conversation={conversation}
          variant="docked"
          onSent={(result) => {
            if (result.ok && result.message) setMessages((prev) => [...(prev ?? []), result.message!]);
          }}
        />
        <div className={styles.messages} />
      </div>
    );
  }

  if (messages.length === 0) {
    // HOME state: centered greeting + composer, undocked.
    const title = conversationTitle(conversation, myBeeId);
    return (
      <div className={styles.pane}>
        {backBtn}
        <div className={styles.homeWrap}>
          <h1 className={styles.greeting}>Say hello to {title}</h1>
          <p className={styles.greetingSub}>Your first message here docks the composer to the bottom.</p>
          <div className={styles.homeComposer}>
            <Composer
              conversationId={conversation.id}
              conversation={conversation}
              variant="centered"
              onSent={(result) => {
                if (result.ok && result.message) setMessages((prev) => [...(prev ?? []), result.message!]);
              }}
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.pane}>
      {backBtn}
      <ThreadHeader
        conversation={conversation}
        myBeeId={myBeeId}
        messages={messages}
        onJumpTo={jumpTo}
        onConversationChanged={onConversationChanged}
      />
      <Composer
        conversationId={conversation.id}
        conversation={conversation}
        variant="docked"
        onSent={(result) => {
          if (result.ok && result.message) {
            forceTopRef.current = true;
            setMessages((prev) => [...(prev ?? []), result.message!]);
          }
        }}
      />
      <div className={styles.messagesWrap}>
        <div
          ref={messagesRef}
          className={styles.messages}
          onScroll={(e) => {
            const el = e.currentTarget;
            const near = el.scrollTop < 80;
            atTopRef.current = near;
            if (near) setUnseenCount(0);
          }}
        >
          {/* Newest first: the thread is ascending, so reverse it for display. */}
          {[...messages].reverse().map((message) => (
            <MessageBubble
              key={message.id}
              message={message}
              conversation={conversation}
              myBeeId={myBeeId}
              pinned={pinnedIds.has(message.id)}
              onChanged={reload}
            />
          ))}
        </div>
        {unseenCount > 0 && (
          <button type="button" className={styles.jumpBtn} onClick={jumpToTop}>
            ↑ {unseenCount === 1 ? '1 new message' : `${unseenCount} new messages`}
          </button>
        )}
      </div>
    </div>
  );
}
