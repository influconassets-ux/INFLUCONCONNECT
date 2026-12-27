'use client';

import { useCallback, useEffect, useState } from 'react';

import type { KnowledgeSource, Passage } from '@influcon/web/api';

/**
 * What the assistant knows, and what it is waiting to be allowed to know
 * (task 1.4.1, AI-01).
 *
 * The approval step is the screen's whole reason for existing, so the
 * extracted text is shown before the approve button, not behind a second
 * click. An owner who approves without reading has still been shown what
 * they approved — and the audit log records that they did.
 */

const KIND_WORDS: Record<string, string> = {
  faq: 'Typed answers',
  document: 'Document',
  web_page: 'Web page',
  pdf: 'PDF',
};

const STATE_WORDS: Record<KnowledgeSource['status'], string> = {
  pending: 'Queued',
  extracting: 'Reading',
  awaiting_approval: 'Waiting for you',
  approved: 'In use',
  rejected: 'Rejected',
  archived: 'Withdrawn',
};

export function Knowledge({
  sources,
  busy,
  onAddText,
  onAddUrl,
  onApprove,
  onReject,
  onArchive,
  loadPassages,
}: {
  sources: readonly KnowledgeSource[];
  busy: boolean;
  onAddText: (input: { title: string; text: string }) => Promise<unknown>;
  onAddUrl: (url: string) => Promise<unknown>;
  onApprove: (id: string) => Promise<unknown>;
  onReject: (id: string, reason: string) => Promise<unknown>;
  onArchive: (id: string) => Promise<unknown>;
  loadPassages: (id: string) => Promise<Passage[]>;
}) {
  const waiting = sources.filter((source) => source.status === 'awaiting_approval');
  const rest = sources.filter((source) => source.status !== 'awaiting_approval');

  return (
    <section className="panel">
      <h2 className="panel__title">What the assistant can say</h2>
      <p className="panel__note">
        The assistant answers only from content you have approved here. It is told never to state a
        price, an offer or a policy that is not written in it — and a reply that states a figure
        your content does not contain goes to a person instead of to the customer.
      </p>

      <Adder busy={busy} onAddText={onAddText} onAddUrl={onAddUrl} />

      {waiting.length > 0 ? (
        <>
          <h3 className="panel__title" style={{ marginTop: 'var(--gap-3)' }}>
            Waiting for you to read
          </h3>
          <div className="rows">
            {waiting.map((source) => (
              <SourceRow
                key={source.id}
                source={source}
                busy={busy}
                onApprove={onApprove}
                onReject={onReject}
                onArchive={onArchive}
                loadPassages={loadPassages}
                openByDefault
              />
            ))}
          </div>
        </>
      ) : null}

      <h3 className="panel__title" style={{ marginTop: 'var(--gap-3)' }}>
        {waiting.length > 0 ? 'Everything else' : 'Content'}
      </h3>

      {rest.length === 0 ? (
        <p className="panel__note">
          Nothing yet. Paste your prices, your opening hours and the five questions you answer most
          — that is usually enough for the assistant to be useful.
        </p>
      ) : (
        <div className="rows">
          {rest.map((source) => (
            <SourceRow
              key={source.id}
              source={source}
              busy={busy}
              onApprove={onApprove}
              onReject={onReject}
              onArchive={onArchive}
              loadPassages={loadPassages}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function SourceRow({
  source,
  busy,
  onApprove,
  onReject,
  onArchive,
  loadPassages,
  openByDefault = false,
}: {
  source: KnowledgeSource;
  busy: boolean;
  onApprove: (id: string) => Promise<unknown>;
  onReject: (id: string, reason: string) => Promise<unknown>;
  onArchive: (id: string) => Promise<unknown>;
  loadPassages: (id: string) => Promise<Passage[]>;
  openByDefault?: boolean;
}) {
  const [passages, setPassages] = useState<Passage[] | null>(null);
  const [open, setOpen] = useState(openByDefault);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');

  const waiting = source.status === 'awaiting_approval';

  const fetchPassages = useCallback(async () => {
    setPassages(await loadPassages(source.id));
  }, [loadPassages, source.id]);

  // Anything waiting for approval opens with its text already showing, so
  // the words are in front of the person before the approve button is.
  useEffect(() => {
    if (open && passages === null) void fetchPassages();
  }, [open, passages, fetchPassages]);

  function toggle() {
    setOpen((was) => !was);
  }

  return (
    <div className={`row ${waiting ? 'row--waiting' : ''}`}>
      <div className="row__main">
        <span className="row__name">{source.title}</span>
        <span className="row__meta">
          {KIND_WORDS[source.kind] ?? source.kind} · {source.chunkCount}{' '}
          {source.chunkCount === 1 ? 'passage' : 'passages'}
          {source.charCount ? ` · ${source.charCount.toLocaleString()} characters` : ''} ·{' '}
          <span className={`state state--${stateClass(source.status)}`}>
            {STATE_WORDS[source.status]}
          </span>
          {source.rejectReason ? ` — ${source.rejectReason}` : ''}
        </span>

        {source.extractError ? <p className="locked">{source.extractError}</p> : null}

        {open ? (
          <div className="passages">
            {passages === null ? (
              <p className="passage__where">Reading…</p>
            ) : passages.length === 0 ? (
              <p className="passage__where">No text was found in this.</p>
            ) : (
              passages.map((passage) => (
                <div className="passage" key={passage.ordinal}>
                  {passage.locator ? (
                    <span className="passage__where">{passage.locator}</span>
                  ) : null}
                  <p>{passage.content}</p>
                </div>
              ))
            )}
          </div>
        ) : null}

        {rejecting ? (
          <div className="setting__row" style={{ marginTop: 'var(--gap-2)' }}>
            <input
              type="text"
              aria-label="Why you are rejecting this"
              placeholder="Why? (kept for your own record)"
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
              }}
            />
            <button
              type="button"
              className="act"
              disabled={busy || reason.trim().length === 0}
              onClick={() => {
                void onReject(source.id, reason.trim()).then(() => {
                  setRejecting(false);
                  setReason('');
                });
              }}
            >
              Reject it
            </button>
          </div>
        ) : null}
      </div>

      <div className="row__acts">
        <button type="button" className="act act--quiet" onClick={toggle}>
          {open ? 'Hide text' : 'Read text'}
        </button>

        {waiting ? (
          <>
            <button
              type="button"
              className="act act--strong"
              disabled={busy}
              onClick={() => void onApprove(source.id)}
            >
              Approve
            </button>
            <button
              type="button"
              className="act"
              disabled={busy}
              onClick={() => {
                setRejecting((was) => !was);
              }}
            >
              Reject
            </button>
          </>
        ) : null}

        {source.status === 'approved' ? (
          <button
            type="button"
            className="act"
            disabled={busy}
            onClick={() => void onArchive(source.id)}
          >
            Withdraw
          </button>
        ) : null}
      </div>
    </div>
  );
}

function stateClass(status: KnowledgeSource['status']): string {
  if (status === 'approved') return 'approved';
  if (status === 'awaiting_approval') return 'waiting';
  if (status === 'rejected') return 'rejected';
  if (status === 'archived') return 'archived';
  return 'pending';
}

/**
 * Two doors in: paste text, or give a page address.
 *
 * Pasting is first because it is what a business actually does first — the
 * price list is in somebody's head or in a WhatsApp message, not on a page
 * we can fetch.
 */
function Adder({
  busy,
  onAddText,
  onAddUrl,
}: {
  busy: boolean;
  onAddText: (input: { title: string; text: string }) => Promise<unknown>;
  onAddUrl: (url: string) => Promise<unknown>;
}) {
  const [mode, setMode] = useState<'text' | 'url'>('text');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [url, setUrl] = useState('');

  return (
    <div className="adder">
      <div className="adder__tabs">
        <button
          type="button"
          className="filter"
          aria-pressed={mode === 'text'}
          onClick={() => {
            setMode('text');
          }}
        >
          Type or paste
        </button>
        <button
          type="button"
          className="filter"
          aria-pressed={mode === 'url'}
          onClick={() => {
            setMode('url');
          }}
        >
          Read a page
        </button>
      </div>

      {mode === 'text' ? (
        <>
          <div className="setting">
            <label className="setting__label" htmlFor="k-title">
              What is this?
            </label>
            <input
              id="k-title"
              type="text"
              placeholder="Prices, Opening hours, Common questions…"
              value={title}
              onChange={(event) => {
                setTitle(event.target.value);
              }}
            />
          </div>
          <div className="setting">
            <label className="setting__label" htmlFor="k-text">
              The text
            </label>
            <span className="setting__why">
              Write it the way you would say it. Put each price and each condition in the same
              paragraph — the assistant reads them together.
            </span>
            <textarea
              id="k-text"
              value={text}
              onChange={(event) => {
                setText(event.target.value);
              }}
            />
          </div>
          <button
            type="button"
            className="act act--strong"
            disabled={busy || !title.trim() || !text.trim()}
            onClick={() => {
              void onAddText({ title: title.trim(), text }).then(() => {
                setTitle('');
                setText('');
              });
            }}
          >
            Add it
          </button>
        </>
      ) : (
        <>
          <div className="setting">
            <label className="setting__label" htmlFor="k-url">
              Page address
            </label>
            <span className="setting__why">
              One page at a time, from your own website. We read the words on it; you still approve
              them before the assistant can use them.
            </span>
            <input
              id="k-url"
              type="text"
              placeholder="https://example.com/prices"
              value={url}
              onChange={(event) => {
                setUrl(event.target.value);
              }}
            />
          </div>
          <button
            type="button"
            className="act act--strong"
            disabled={busy || !url.trim()}
            onClick={() => {
              void onAddUrl(url.trim()).then(() => {
                setUrl('');
              });
            }}
          >
            Read the page
          </button>
        </>
      )}
    </div>
  );
}
