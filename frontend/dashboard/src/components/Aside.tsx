'use client';

import { useState } from 'react';

import type { Conversation, Note } from '@influcon/web/api';
import { channelName, clockTime, dayLabel, shortSince } from '@influcon/web/time';

/**
 * Who this is, and what colleagues have said about them.
 *
 * Notes cannot be edited once written — they are a record one colleague
 * leaves for another, and a record that can be rewritten afterwards is
 * worth nothing in a dispute. The screen says so rather than letting
 * someone discover it by trying.
 */

interface Props {
  readonly conversation: Conversation;
  readonly notes: readonly Note[];
  readonly busy: boolean;
  readonly onAddNote: (body: string) => Promise<void>;
  readonly onSummarise: () => Promise<void>;
}

export function Aside({ conversation, notes, busy, onAddNote, onSummarise }: Props) {
  const [text, setText] = useState('');

  async function add() {
    const body = text.trim();
    if (!body) return;
    setText('');
    try {
      await onAddNote(body);
    } catch {
      setText(body);
    }
  }

  return (
    <aside className="aside" aria-label="About this customer">
      <section className="aside__section">
        <h3 className="aside__title">This conversation</h3>
        <dl className="facts">
          <dt>Channel</dt>
          <dd>{channelName(conversation.channelKind)}</dd>

          <dt>Answering</dt>
          <dd>{conversation.state === 'staff_handling' ? 'A person' : 'The assistant'}</dd>

          <dt>Last message</dt>
          <dd>{conversation.lastMessageAt ? shortSince(conversation.lastMessageAt) : '—'}</dd>

          <dt>Waiting</dt>
          <dd>
            {conversation.awaitingReplySince ? shortSince(conversation.awaitingReplySince) : 'No'}
          </dd>
        </dl>
      </section>

      <section className="aside__section">
        <h3 className="aside__title">Summary</h3>
        <p style={{ margin: '0 0 0.75rem', fontSize: 'var(--step--1)' }}>
          {conversation.summary ?? 'No summary yet.'}
        </p>
        <button
          type="button"
          className="act"
          disabled={busy}
          onClick={() => {
            void onSummarise();
          }}
        >
          {conversation.summary ? 'Update summary' : 'Write a summary'}
        </button>
      </section>

      <section className="aside__section">
        <h3 className="aside__title">Notes for the team</h3>

        {notes.length === 0 ? (
          <p style={{ margin: '0 0 0.75rem', fontSize: 'var(--step--1)', color: 'var(--ink-2)' }}>
            Nothing noted yet. Anything you add here stays internal — the customer never sees it.
          </p>
        ) : (
          <ul className="notes">
            {notes.map((note) => (
              <li className="note" key={note.id}>
                {note.body}
                <span className="note__when">
                  {dayLabel(note.createdAt)} at {clockTime(note.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}

        <textarea
          className="note__box"
          placeholder="Add a note"
          aria-label="Add a note"
          value={text}
          disabled={busy}
          onChange={(event) => {
            setText(event.target.value);
          }}
        />
        <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem', alignItems: 'center' }}>
          <button
            type="button"
            className="act"
            disabled={busy || text.trim().length === 0}
            onClick={() => {
              void add();
            }}
          >
            Add note
          </button>
          <span style={{ fontSize: 'var(--step--1)', color: 'var(--ink-3)' }}>
            Notes cannot be changed later.
          </span>
        </div>
      </section>
    </aside>
  );
}
