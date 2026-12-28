'use client';

import type { Conversation } from '@influcon/web/api';
import { channelName, displayName, pressureOf, shortSince } from '@influcon/web/time';

/**
 * The queue.
 *
 * Ruled entries, not cards. The red margin down the left edge is the only
 * strong colour in the column, and it means one thing: somebody is
 * waiting. Its weight is how long. A person glancing at this from three
 * feet away should be able to tell whether anything needs them without
 * reading a word.
 *
 * Ordering comes from the server, which puts the longest wait first. The
 * screen does not re-sort: a list that reorders while you are reaching for
 * a row is how the wrong conversation gets opened.
 */

export type Filter = 'open' | 'waiting' | 'mine' | 'closed';

const FILTERS: ReadonlyArray<{ id: Filter; label: string }> = [
  { id: 'open', label: 'All open' },
  { id: 'waiting', label: 'Waiting' },
  { id: 'mine', label: 'Mine' },
  { id: 'closed', label: 'Closed' },
];

interface Props {
  readonly conversations: readonly Conversation[];
  readonly selectedId: string | null;
  readonly filter: Filter;
  readonly alertMinutes: number;
  readonly loading: boolean;
  readonly onSelect: (id: string) => void;
  readonly onFilter: (filter: Filter) => void;
}

export function Queue({
  conversations,
  selectedId,
  filter,
  alertMinutes,
  loading,
  onSelect,
  onFilter,
}: Props) {
  return (
    <nav className="queue" aria-label="Conversations">
      <div className="queue__filters">
        {FILTERS.map((option) => (
          <button
            key={option.id}
            type="button"
            className="filter"
            aria-pressed={filter === option.id}
            onClick={() => {
              onFilter(option.id);
            }}
          >
            {option.label}
          </button>
        ))}
      </div>

      {conversations.length === 0 ? (
        <div className="queue__empty">{emptyWords(filter, loading)}</div>
      ) : (
        <ul className="queue__list">
          {conversations.map((conversation) => (
            <li key={conversation.id}>
              <Entry
                conversation={conversation}
                selected={conversation.id === selectedId}
                alertMinutes={alertMinutes}
                onSelect={onSelect}
              />
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
}

function Entry({
  conversation,
  selected,
  alertMinutes,
  onSelect,
}: {
  conversation: Conversation;
  selected: boolean;
  alertMinutes: number;
  onSelect: (id: string) => void;
}) {
  const pressure = pressureOf(conversation.awaitingReplySince, alertMinutes);
  const waited = shortSince(conversation.awaitingReplySince);
  const name = displayName(conversation.contactName, conversation.channelKind);

  return (
    <button
      type="button"
      className="entry"
      data-pressure={pressure}
      aria-current={selected}
      onClick={() => {
        onSelect(conversation.id);
      }}
    >
      <span className="entry__clock">
        {conversation.awaitingReplySince ? waited : shortSince(conversation.lastMessageAt) || '—'}
      </span>

      {/*
        min-width: 0 is load-bearing, not tidying. A grid item defaults to
        min-width: auto, which refuses to shrink below its content, so one
        long word in a preview widened this column until the queue grew a
        horizontal scrollbar of its own.
      */}
      <span className="entry__body">
        <span className="entry__who">
          <span className="entry__name">{name}</span>
          <span className="entry__channel">{channelName(conversation.channelKind)}</span>
        </span>

        {/*
          The last thing said, not the summary. Somebody scanning twenty
          rows is deciding which to open, and for that the only useful
          line is what was actually said last. The summary belongs in the
          panel, where somebody about to take the conversation over reads
          it once.
        */}
        {conversation.preview ? (
          <span className="entry__line">
            {conversation.previewFromCustomer ? null : <span className="entry__from">You: </span>}
            {conversation.preview}
          </span>
        ) : null}

        <span className="entry__marks">
          {conversation.state === 'staff_handling' ? (
            <span className="mark mark--held">Held by a person</span>
          ) : null}
          {conversation.hasPendingDraft ? (
            <span className="mark mark--draft">Reply ready</span>
          ) : null}
          {conversation.openAlerts > 0 ? (
            <span className="mark mark--alert">
              {conversation.openAlerts === 1
                ? 'Needs attention'
                : `${String(conversation.openAlerts)} need attention`}
            </span>
          ) : null}
          {conversation.state === 'closed' ? <span className="mark">Closed</span> : null}
        </span>
      </span>
    </button>
  );
}

/**
 * An empty list is a statement about the business, not an error. Say which
 * kind of empty it is, because "nobody is waiting" and "nothing matched
 * this filter" mean completely different things to the person reading it.
 */
function emptyWords(filter: Filter, loading: boolean) {
  if (loading) return <p>Loading conversations.</p>;

  switch (filter) {
    case 'waiting':
      return (
        <>
          <p>Nobody is waiting.</p>
          <p>Every customer has had a reply.</p>
        </>
      );
    case 'mine':
      return (
        <>
          <p>Nothing is assigned to you.</p>
          <p>Open a conversation from All open and take it over to claim it.</p>
        </>
      );
    case 'closed':
      return <p>No closed conversations yet.</p>;
    default:
      return (
        <>
          <p>No conversations yet.</p>
          <p>They appear here as soon as someone messages your WhatsApp number or website chat.</p>
        </>
      );
  }
}
