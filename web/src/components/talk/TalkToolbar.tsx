'use client';

/* WAGGLES TOOLBAR (ported from TALK_TOOLBAR1, OWNER_RULING_TALK_TOOLBAR_20261126): the Events-style tab
 * row at the top of Messages. Six equal grid cells: Search, Messages, Rooms, Roulette, Calls, "+".
 * Contacts is omitted (N/A to the standalone Waggles backend). Rooms and Roulette are the reserved
 * Open / Random surface, so those cells navigate to /chat rather than switching a view here.
 *
 * Search is a TAB: it opens a box under the row and the results are the content beneath it. The term
 * lives in the URL (`?view=search&q=`). This component only reports clicks; the page owns navigation.
 *
 * UI law: square cells, no white boxes, astra colour on the active/hovered cell's icon + label only. */

import { useEffect, useRef, useState } from 'react';
import { MessageSquare, Phone, Plus, Search, Shuffle, DoorOpen } from 'lucide-react';
import type { TalkTab } from '@/lib/routes';
import styles from './TalkToolbar.module.css';

/** Wait this long after the last keystroke before the URL (and so the results) update. */
const SEARCH_DEBOUNCE_MS = 300;

type CellId = TalkTab | 'rooms' | 'roulette';

const CELLS: { id: CellId; label: string; icon: typeof Search; href?: string }[] = [
  { id: 'search', label: 'Search', icon: Search },
  { id: 'messages', label: 'Messages', icon: MessageSquare },
  { id: 'rooms', label: 'Rooms', icon: DoorOpen, href: '/chat?mode=rooms' },
  { id: 'roulette', label: 'Roulette', icon: Shuffle, href: '/chat?mode=roulette' },
  { id: 'calls', label: 'Calls', icon: Phone },
  { id: 'new', label: 'New', icon: Plus },
];

export function TalkToolbar({
  tab,
  q,
  onSelect,
  onSearchTerm,
  onOpenSurface,
}: {
  tab: TalkTab;
  /** The search term currently in the URL. */
  q: string;
  onSelect: (tab: TalkTab) => void;
  /** Debounced: the settled search term, to be written into the URL. */
  onSearchTerm: (term: string) => void;
  /** Rooms / Roulette: leave for the reserved Open / Random surface. */
  onOpenSurface: (href: string) => void;
}) {
  const [term, setTerm] = useState(q);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchOpen = tab === 'search';

  // Keep the box in step with the URL (Back / a deep link changes q under us).
  useEffect(() => {
    setTerm(q);
  }, [q]);

  // Live results: the URL (and so the results) follow the term once it settles.
  useEffect(() => {
    if (!searchOpen) return;
    const t = term.trim();
    if (t === q) return;
    const id = window.setTimeout(() => onSearchTerm(t), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [term, searchOpen]);

  useEffect(() => {
    if (searchOpen) inputRef.current?.focus();
  }, [searchOpen]);

  return (
    <header className={styles.head}>
      <div className={styles.tabs} role="toolbar" aria-label="Messages">
        {CELLS.map(({ id, label, icon: Icon, href }) => {
          const pressed = !href && tab === id;
          const common = {
            className: styles.tabBtn,
            'aria-label': id === 'new' ? 'New message or group' : label,
            title: id === 'new' ? 'New message or group' : label,
            'data-testid': `talk-tab-${id}`,
          };
          const inner = (
            <>
              <Icon size={15} aria-hidden="true" />
              <span className={styles.tabLabel}>{label}</span>
            </>
          );
          return href ? (
            <button key={id} type="button" {...common} onClick={() => onOpenSurface(href)}>
              {inner}
            </button>
          ) : (
            <button
              key={id}
              type="button"
              {...common}
              aria-pressed={pressed}
              onClick={() => onSelect(id as TalkTab)}
            >
              {inner}
            </button>
          );
        })}
      </div>

      {searchOpen ? (
        <form
          className={styles.searchPanel}
          role="search"
          data-testid="talk-search-panel"
          onSubmit={(e) => {
            e.preventDefault();
            onSearchTerm(term.trim());
          }}
        >
          <div className={styles.searchWrap}>
            <Search size={15} className={styles.searchIcon} aria-hidden="true" />
            <input
              ref={inputRef}
              type="search"
              className={styles.search}
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              placeholder="Search conversations"
              aria-label="Search conversations"
            />
          </div>
        </form>
      ) : null}
    </header>
  );
}
