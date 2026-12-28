'use client';

import { useCallback, useEffect, useState } from 'react';

import type { KnowledgeSource, Passage, SiteDiscovery } from '@influcon/web/api';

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
  onDiscover,
  onReadPages,
  onApprove,
  onReject,
  onArchive,
  loadPassages,
}: {
  sources: readonly KnowledgeSource[];
  busy: boolean;
  onAddText: (input: { title: string; text: string }) => Promise<unknown>;
  onAddUrl: (url: string) => Promise<unknown>;
  onDiscover: (url: string) => Promise<SiteDiscovery>;
  onReadPages: (
    urls: readonly string[],
    report: (done: number, url: string) => void,
  ) => Promise<ReadResult>;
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

      <Adder
        busy={busy}
        onAddText={onAddText}
        onAddUrl={onAddUrl}
        onDiscover={onDiscover}
        onReadPages={onReadPages}
      />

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

/** What happened when a batch of pages was read. */
export interface ReadResult {
  added: number;
  failed: { url: string; reason: string }[];
}

/**
 * Three doors in, widest first: read my website, type it, read one page.
 *
 * The website door leads with a question rather than a crawl. We fetch the
 * one address typed, list the pages linked from it, and stop. The owner
 * then says which of them the assistant may read. That order matters: a
 * crawler would already have read the careers page and the blog before
 * anyone could object, and unreading content is not a thing we can offer.
 * Asking first costs one extra click and keeps the choice where it belongs.
 */
function Adder({
  busy,
  onAddText,
  onAddUrl,
  onDiscover,
  onReadPages,
}: {
  busy: boolean;
  onAddText: (input: { title: string; text: string }) => Promise<unknown>;
  onAddUrl: (url: string) => Promise<unknown>;
  onDiscover: (url: string) => Promise<SiteDiscovery>;
  onReadPages: (
    urls: readonly string[],
    report: (done: number, url: string) => void,
  ) => Promise<ReadResult>;
}) {
  const [mode, setMode] = useState<'site' | 'text' | 'url'>('site');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [url, setUrl] = useState('');

  return (
    <div className="adder">
      <div className="adder__tabs">
        <button
          type="button"
          className="filter"
          aria-pressed={mode === 'site'}
          onClick={() => {
            setMode('site');
          }}
        >
          Read my website
        </button>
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
          Read one page
        </button>
      </div>

      {mode === 'site' ? (
        <SiteReader busy={busy} onDiscover={onDiscover} onRead={onReadPages} />
      ) : null}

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
      ) : null}

      {mode === 'url' ? (
        <>
          <div className="setting">
            <label className="setting__label" htmlFor="k-url">
              Page address
            </label>
            <span className="setting__why">
              One page, read on its own. We read the words on it; you still approve them before the
              assistant can use them.
            </span>
            <input
              id="k-url"
              type="text"
              placeholder="example.com/prices"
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
      ) : null}
    </div>
  );
}

/**
 * Give us your address, pick your pages, watch them come in.
 *
 * A small site starts with everything ticked: the owner knows which page is
 * the careers page and we do not, so the fastest honest default is all of
 * them with the list in front of them. Past a dozen it starts with nothing
 * ticked instead — a page built on a theme links to everything it has, and
 * a tick already in every box is us deciding to read thirty pages while
 * looking like the owner decided it.
 */
const TICK_ALL_UP_TO = 12;
function SiteReader({
  busy,
  onDiscover,
  onRead,
}: {
  busy: boolean;
  onDiscover: (url: string) => Promise<SiteDiscovery>;
  onRead: (
    urls: readonly string[],
    report: (done: number, url: string) => void,
  ) => Promise<ReadResult>;
}) {
  const [site, setSite] = useState('');
  const [looking, setLooking] = useState(false);
  const [found, setFound] = useState<SiteDiscovery | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [progress, setProgress] = useState<{ done: number; total: number; url: string } | null>(
    null,
  );
  const [result, setResult] = useState<ReadResult | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const look = useCallback(() => {
    const typed = site.trim();
    if (!typed) return;

    setLooking(true);
    setProblem(null);
    setResult(null);
    setFound(null);

    void onDiscover(typed)
      .then((discovery) => {
        setFound(discovery);
        setPicked(
          discovery.pages.length <= TICK_ALL_UP_TO
            ? new Set(discovery.pages.map((page) => page.url))
            : new Set(),
        );
      })
      .catch((error: unknown) => {
        setProblem(
          error instanceof Error ? error.message : 'We could not open that address. Check it?',
        );
      })
      .finally(() => {
        setLooking(false);
      });
  }, [site, onDiscover]);

  const read = useCallback(() => {
    if (!found) return;

    const urls = found.pages.map((page) => page.url).filter((each) => picked.has(each));
    if (urls.length === 0) return;

    setProgress({ done: 0, total: urls.length, url: urls[0] ?? '' });
    setProblem(null);

    void onRead(urls, (done, each) => {
      setProgress({ done, total: urls.length, url: each });
    })
      .then((outcome) => {
        setResult(outcome);
        setFound(null);
        setPicked(new Set());
        setSite('');
      })
      .catch((error: unknown) => {
        setProblem(error instanceof Error ? error.message : 'The reading stopped partway.');
      })
      .finally(() => {
        setProgress(null);
      });
  }, [found, picked, onRead]);

  if (progress) {
    return (
      <div className="site">
        <p className="site__status">
          Reading page {String(Math.min(progress.done + 1, progress.total))} of{' '}
          {String(progress.total)}
        </p>
        <p className="site__where">{shortPath(progress.url)}</p>
        <div
          className="site__bar"
          role="progressbar"
          aria-valuenow={progress.done}
          aria-valuemin={0}
          aria-valuemax={progress.total}
        >
          <span
            className="site__bar-fill"
            style={{ width: `${String(Math.round((progress.done / progress.total) * 100))}%` }}
          />
        </div>
        <p className="setting__why">
          Each page is fetched, read and cut into passages. Leave this open until it finishes.
        </p>
      </div>
    );
  }

  return (
    <div className="site">
      <div className="setting">
        <label className="setting__label" htmlFor="k-site">
          Your website
        </label>
        <span className="setting__why">
          We open this one address and list the pages it links to. Nothing is read until you say
          which pages, and nothing reaches your customers until you approve the text.
        </span>
        <div className="site__row">
          <input
            id="k-site"
            type="text"
            placeholder="sharmajisalon.in"
            value={site}
            onChange={(event) => {
              setSite(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') look();
            }}
          />
          <button
            type="button"
            className="act act--strong"
            disabled={busy || looking || !site.trim()}
            onClick={look}
          >
            {looking ? 'Looking…' : 'Find my pages'}
          </button>
        </div>
      </div>

      {problem ? <p className="site__problem">{problem}</p> : null}

      {result ? (
        <div className="site__done">
          <p className="site__status">
            {plural(result.added, 'page')} read, waiting for you to approve below.
          </p>
          {result.failed.length > 0 ? (
            <ul className="site__failed">
              {result.failed.map((miss) => (
                <li key={miss.url}>
                  <span className="site__where">{shortPath(miss.url)}</span> {miss.reason}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {found ? (
        <>
          <div className="site__head">
            <h4 className="site__origin">
              {plural(found.pages.length, 'page')} on {found.origin}
            </h4>
            <div className="site__picks">
              <button
                type="button"
                className="linkish"
                onClick={() => {
                  setPicked(new Set(found.pages.map((page) => page.url)));
                }}
              >
                Select all
              </button>
              <button
                type="button"
                className="linkish"
                onClick={() => {
                  setPicked(new Set());
                }}
              >
                Clear
              </button>
            </div>
          </div>

          <ul className="site__pages">
            {found.pages.map((page) => (
              <li key={page.url} className="site__page">
                <label className="site__pick">
                  <input
                    type="checkbox"
                    checked={picked.has(page.url)}
                    onChange={(event) => {
                      setPicked((current) => {
                        const next = new Set(current);
                        if (event.target.checked) next.add(page.url);
                        else next.delete(page.url);
                        return next;
                      });
                    }}
                  />
                  <span className="site__name">{page.title}</span>
                  <span className="site__where">{shortPath(page.url)}</span>
                </label>
              </li>
            ))}
          </ul>

          <button
            type="button"
            className="act act--strong"
            disabled={busy || picked.size === 0}
            onClick={read}
          >
            {picked.size === 0 ? 'Pick the pages to read' : `Read ${plural(picked.size, 'page')}`}
          </button>
          <p className="setting__why">
            {found.pages.length > TICK_ALL_UP_TO
              ? 'Tick the pages that say what you sell, what it costs and when you are open. Fewer, better pages make a better assistant than every page you have.'
              : 'Untick anything that is not about what you sell — careers, the blog, terms. The assistant answers better from less.'}
          </p>
        </>
      ) : null}
    </div>
  );
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}

/** The part of an address a person recognises: the path, or the host. */
function shortPath(raw: string): string {
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname.replace(/\/$/, '');
    return path === '' ? parsed.hostname : path;
  } catch {
    return raw;
  }
}
