'use client';

/* ============================================================
   TALK ASTRA HOME (TALK_CONCEPT v0.1 s2/s4) - messaging-FIRST full-window view.

   WAGGLES TOOLBAR (ported from TALK_TOOLBAR1): the two-pane list+thread split is gone. The top is the
   tab toolbar (TalkToolbar): Search, Messages, Rooms, Roulette, Calls, "+". Below it, the active tab's
   content at full width. An open conversation takes the WHOLE width (no toolbar) with "← Conversations".

   ROUTE STATE. Everything is the URL, so Back/Forward/refresh keep it:
     /?view=<tab>        the toolbar tab (bare `/` = Messages)
     /?f=dm|group|following   the Messages filter
     /?view=search&q=    the Search term (a legacy /?q= link opens Search)
     /c/<conversationId> an open conversation
   Reads go through useSearchParams()/usePathname(); writes are history.pushState/replaceState.

   Signed-out in LIVE mode -> the Door (own file). MOCK mode always shows the full home.
   ============================================================ */

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useSession } from '@/lib/auth';
import { DATA_SOURCE, useTalkData } from '@/lib/data/provider';
import type { TalkConversation } from '@/lib/contract';
import { Door } from './Door';
import { ConversationList, ConversationRows } from './ConversationList';
import { CallsView } from './CallsView';
import { NewMessage } from './NewMessage';
import { ThreadPane } from './ThreadPane';
import { TalkToolbar } from './TalkToolbar';
import {
  conversationPath,
  parseConversationPath,
  parseFilter,
  parseTab,
  tabPath,
  type MessageFilter,
  type TalkTab,
} from '@/lib/routes';
import styles from './TalkHome.module.css';

interface TalkHomeProps {
  /** Server-read seeds (`/?q=`, `/?view=`, `/?f=`); the live URL (useSearchParams) wins once mounted. */
  initialSearch?: string;
  initialView?: string;
  initialFilter?: string;
  /** TALK_CONVURL1 - set by the `/c/[conversationId]` route; absent on `/`. */
  initialConversationId?: string;
}

export function TalkHome({ initialSearch, initialView, initialFilter, initialConversationId }: TalkHomeProps) {
  const session = useSession();
  const data = useTalkData();
  const router = useRouter();
  const [conversations, setConversations] = useState<TalkConversation[] | null>(null);

  /* ------------------------------------------------------------------
     THE URL IS THE STATE. `sp` is null only outside a Next render (never in the app); the server
     seeds cover that case. A conversation named by the pathname is the bee's explicit choice.
     ------------------------------------------------------------------ */
  const pathname = usePathname();
  const sp = useSearchParams();
  const q = sp ? sp.get('q') ?? '' : initialSearch ?? '';
  const tab: TalkTab = parseTab(sp ? sp.get('view') : initialView, q);
  const filter: MessageFilter = parseFilter(sp ? sp.get('f') : initialFilter);

  // The deep-link seed is dismissible, so Back actually clears it; without this, routeId fell back to
  // the sticky initialConversationId prop and the thread re-selected itself.
  const [initialDismissed, setInitialDismissed] = useState(false);
  const routeId = parseConversationPath(pathname) ?? (initialDismissed ? null : initialConversationId) ?? null;
  // True once THIS session pushed the conversation entry, so "← Conversations" can be a real Back
  // (landing on the exact tab/filter/search the bee left) instead of minting a new entry.
  const pushedConversation = useRef(false);

  const showDoor = DATA_SOURCE === 'live' && session.ready && !session.signedIn;

  // The conversation list. The search seam (listConversations({search})) does the filtering, and is only
  // handed the term while the Search tab is open, so the Messages tab always shows everything.
  const searchTerm = tab === 'search' ? q.trim() : '';
  useEffect(() => {
    if (showDoor) return;
    let live = true;
    void data.listConversations(searchTerm ? { search: searchTerm } : undefined).then((rows) => {
      if (live) setConversations(rows);
    });
    return () => {
      live = false;
    };
    // Mock never changes source; live re-fetches once the session resolves or the term settles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, showDoor, session.signedIn, searchTerm]);

  const pushTab = useCallback((next: TalkTab, opts: { filter?: MessageFilter; q?: string } = {}) => {
    window.history.pushState(null, '', tabPath(next, opts));
  }, []);

  const onSelectTab = useCallback(
    (next: TalkTab) => {
      // Clicking the active Search cell closes it (back to Messages), same as Events' Search tab.
      if (next === 'search' && tab === 'search') return pushTab('messages');
      pushTab(next, next === 'search' ? { q } : {});
    },
    [pushTab, tab, q],
  );

  if (DATA_SOURCE === 'live' && !session.ready) {
    return <div className={styles.loading}>Loading...</div>;
  }
  if (showDoor) return <Door />;
  if (conversations === null) {
    return <div className={styles.loading}>Loading your conversations...</div>;
  }

  /** TALK_CONVURL1 - reflect a selection into the address bar; opening a thread is somewhere you can go Back from. */
  const selectConversation = (id: string) => {
    pushedConversation.current = true;
    window.history.pushState(null, '', conversationPath(id));
  };

  /**
   * TALK_STARTDM1 - a conversation was just started (new, or an existing one `startDirect` returned
   * idempotently). Re-fetch UNFILTERED so the new row's real participants/title come from the seam
   * (never invented locally), then open it. A stale search term must never hide what the bee just did.
   */
  const handleStarted = (id: string) => {
    void data.listConversations().then((rows) => {
      setConversations(rows);
      selectConversation(id);
    });
  };

  /** "← Conversations": a real Back when we pushed the thread entry; else (deep link) the Messages tab. */
  const closeConversation = () => {
    setInitialDismissed(true);
    if (pushedConversation.current) {
      pushedConversation.current = false;
      window.history.back();
    } else {
      pushTab('messages');
    }
  };

  // Mute/disappearing/group-membership changes live on TalkConversation, not TalkMessage - re-fetch the
  // list (which the open conversation is derived from).
  const refreshConversations = () => {
    void data.listConversations(searchTerm ? { search: searchTerm } : undefined).then(setConversations);
  };

  const selected = routeId ? conversations.find((c) => c.id === routeId) ?? null : null;

  // A conversation URL (or a pick) -> the thread at FULL width. A deep link to a thread that is not in
  // this list shows the empty-thread pane: the seam is RLS-scoped, "not in your list" == "not yours".
  if (routeId) {
    return (
      <div className={styles.threadWrap}>
        <ThreadPane
          conversation={selected}
          myBeeId={session.beeId}
          onConversationChanged={refreshConversations}
          onBack={closeConversation}
        />
      </div>
    );
  }

  const needle = q.trim();

  return (
    <div className={styles.wrap}>
      <TalkToolbar
        tab={tab}
        q={q}
        onSelect={onSelectTab}
        onSearchTerm={(term) => window.history.replaceState(null, '', tabPath('search', { q: term }))}
        onOpenSurface={(href) => router.push(href)}
      />

      <div className={styles.content}>
        {tab === 'messages' && (
          <ConversationList
            conversations={conversations}
            myBeeId={session.beeId}
            onSelect={selectConversation}
            onStarted={handleStarted}
            filter={filter}
            onFilter={(f) => window.history.replaceState(null, '', tabPath('messages', { filter: f }))}
          />
        )}

        {tab === 'search' &&
          (needle ? (
            <div data-testid="talk-search-results">
              <div className={styles.sectionTitle}>Conversations</div>
              <ConversationRows
                conversations={conversations}
                myBeeId={session.beeId}
                onSelect={selectConversation}
                emptyText={`No conversation matches "${needle}".`}
              />
            </div>
          ) : (
            <div className={styles.empty}>Type to search your conversations.</div>
          ))}

        {tab === 'calls' && <CallsView conversations={conversations} myBeeId={session.beeId} />}

        {tab === 'new' && (
          <div className={styles.newWrap} data-testid="talk-new">
            <NewMessage onStarted={handleStarted} />
          </div>
        )}
      </div>
    </div>
  );
}
