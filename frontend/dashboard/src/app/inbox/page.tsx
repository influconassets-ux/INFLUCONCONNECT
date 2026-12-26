'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  api,
  ApiError,
  eventStreamUrl,
  type Alert,
  type Conversation,
  type Draft,
  type InboxSettings,
  type Me,
  type Note,
  type TranscriptMessage,
  type WindowStatus,
} from '@influcon/web/api';
import { Aside } from '../../components/Aside';
import { ConversationPane } from '../../components/Conversation';
import { Queue, type Filter } from '../../components/Queue';

/**
 * The inbox.
 *
 * One screen, three columns: who is waiting, what was said, and who they
 * are. Everything on it answers a question the person at the counter is
 * actually asking — who needs me, what do I say, and what has my colleague
 * already told them.
 *
 * Live updates arrive as server-sent events carrying a type and an id and
 * nothing else; this screen re-reads through the ordinary API. That is
 * deliberate on the server's side and it means a notification can never
 * show something the reader is not allowed to see.
 */
export default function InboxPage() {
  const router = useRouter();

  const [me, setMe] = useState<Me | null>(null);
  const [settings, setSettings] = useState<InboxSettings | null>(null);
  const [conversations, setConversations] = useState<readonly Conversation[]>([]);
  const [alerts, setAlerts] = useState<readonly Alert[]>([]);
  const [filter, setFilter] = useState<Filter>('open');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [messages, setMessages] = useState<readonly TranscriptMessage[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [serviceWindow, setServiceWindow] = useState<WindowStatus | null>(null);
  const [notes, setNotes] = useState<readonly Note[]>([]);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;

  /** A failed call either sends us to sign in, or is worth showing. */
  const handle = useCallback(
    (error: unknown) => {
      if (error instanceof ApiError && error.status === 401) {
        router.replace('/sign-in');
        return;
      }
      setProblem(error instanceof ApiError ? error.message : 'Lost contact with the service.');
    },
    [router],
  );

  // --- Reading ---------------------------------------------------------------

  const loadQueue = useCallback(async () => {
    const query =
      filter === 'waiting'
        ? '?waiting=true'
        : filter === 'mine'
          ? '?mine=true'
          : filter === 'closed'
            ? '?state=closed'
            : '';

    try {
      const [list, open] = await Promise.all([
        api<{ conversations: Conversation[] }>(`/inbox/conversations${query}`),
        api<{ alerts: Alert[] }>('/inbox/alerts'),
      ]);
      setConversations(list.conversations);
      setAlerts(open.alerts);
      setProblem(null);
    } catch (error) {
      handle(error);
    } finally {
      setLoading(false);
    }
  }, [filter, handle]);

  const loadConversation = useCallback(
    async (id: string) => {
      try {
        const [thread, noteList] = await Promise.all([
          api<{ messages: TranscriptMessage[]; window: WindowStatus; draft: Draft | null }>(
            `/inbox/conversations/${id}/messages`,
          ),
          api<{ notes: Note[] }>(`/inbox/conversations/${id}/notes`),
        ]);

        // The person may have moved on while this was in flight.
        if (selectedRef.current !== id) return;

        setMessages(thread.messages);
        setServiceWindow(thread.window);
        setDraft(thread.draft);
        setNotes(noteList.notes);
        setProblem(null);
      } catch (error) {
        handle(error);
      }
    },
    [handle],
  );

  // First load: who am I, and what are this workspace's timings.
  useEffect(() => {
    let alive = true;

    void (async () => {
      try {
        const [who, inboxSettings] = await Promise.all([
          api<Me>('/auth/me'),
          api<InboxSettings>('/inbox/settings'),
        ]);
        if (!alive) return;
        setMe(who);
        setSettings(inboxSettings);
      } catch (error) {
        if (alive) handle(error);
      }
    })();

    return () => {
      alive = false;
    };
  }, [handle]);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  useEffect(() => {
    if (selectedId) void loadConversation(selectedId);
  }, [selectedId, loadConversation]);

  // --- Live updates -----------------------------------------------------------

  useEffect(() => {
    if (!me) return;

    const source = new EventSource(eventStreamUrl(), { withCredentials: true });

    source.onmessage = (event: MessageEvent<string>) => {
      let payload: { type?: string; conversationId?: string };
      try {
        payload = JSON.parse(event.data) as typeof payload;
      } catch {
        return;
      }

      // The event says what changed, never what was said. Re-read.
      void loadQueue();
      if (payload.conversationId && payload.conversationId === selectedRef.current) {
        void loadConversation(payload.conversationId);
      }
    };

    // EventSource reconnects on its own; nothing to do but let it.
    source.onerror = () => undefined;

    return () => {
      source.close();
    };
  }, [me, loadQueue, loadConversation]);

  /**
   * A slow fallback poll.
   *
   * The event stream is the fast path, but a conversation can also change
   * because of something no browser did — the sweep handing a held
   * conversation back to the assistant, a delivery status arriving from
   * WhatsApp. Thirty seconds is often enough for a screen somebody is
   * standing in front of, and cheap.
   */
  useEffect(() => {
    const timer = setInterval(() => {
      void loadQueue();
      const id = selectedRef.current;
      if (id) void loadConversation(id);
    }, 30_000);

    return () => {
      clearInterval(timer);
    };
  }, [loadQueue, loadConversation]);

  // --- Acting -------------------------------------------------------------------

  const act = useCallback(
    async (work: () => Promise<unknown>) => {
      setBusy(true);
      try {
        await work();
        await loadQueue();
        const id = selectedRef.current;
        if (id) await loadConversation(id);
        setProblem(null);
      } catch (error) {
        handle(error);
        throw error;
      } finally {
        setBusy(false);
      }
    },
    [loadQueue, loadConversation, handle],
  );

  const selected = conversations.find((conversation) => conversation.id === selectedId) ?? null;

  async function signOut() {
    try {
      await api('/auth/sign-out', { method: 'POST' });
    } finally {
      router.replace('/sign-in');
    }
  }

  const alertMinutes = settings?.waitingAlertMinutes ?? 5;

  return (
    <div className="shell">
      <header className="masthead">
        <p className="masthead__name">InfluCon Connect</p>
        <span className="masthead__where" aria-current="page">
          Inbox
        </span>
        <button
          type="button"
          className="linkish masthead__where"
          onClick={() => {
            router.push('/assistant');
          }}
        >
          Assistant
        </button>
        <button
          type="button"
          className="linkish masthead__where"
          onClick={() => {
            router.push('/leads');
          }}
        >
          Leads
        </button>
        <button
          type="button"
          className="linkish masthead__where"
          onClick={() => {
            router.push('/channels');
          }}
        >
          Channels
        </button>
        <span className="masthead__spacer" />
        {me ? <span className="masthead__who">{me.name}</span> : null}
        <button type="button" className="linkish masthead__who" onClick={() => void signOut()}>
          Sign out
        </button>
      </header>

      <div className="columns" data-reading={selectedId !== null}>
        <Queue
          conversations={conversations}
          selectedId={selectedId}
          filter={filter}
          alertMinutes={alertMinutes}
          loading={loading}
          onSelect={setSelectedId}
          onFilter={(next) => {
            setFilter(next);
            setLoading(true);
          }}
        />

        {selected ? (
          <ConversationPane
            conversation={selected}
            messages={messages}
            draft={draft}
            window={serviceWindow}
            autoReturnMinutes={settings?.autoReturnMinutes ?? 15}
            autoReturnOn={settings?.autoReturnToAi ?? true}
            busy={busy}
            onBack={() => {
              setSelectedId(null);
            }}
            onTakeOver={() => {
              void act(() =>
                api(`/inbox/conversations/${selected.id}/takeover`, {
                  method: 'POST',
                  body: { reason: 'staff_initiated' },
                }),
              ).catch(() => undefined);
            }}
            onHandBack={() => {
              void act(() =>
                api(`/inbox/conversations/${selected.id}/handback`, { method: 'POST' }),
              ).catch(() => undefined);
            }}
            onClose={() => {
              void act(() =>
                api(`/inbox/conversations/${selected.id}/close`, { method: 'POST' }),
              ).catch(() => undefined);
            }}
            onReply={(body) =>
              act(() =>
                api(`/inbox/conversations/${selected.id}/reply`, {
                  method: 'POST',
                  // Stable across a double click and a retry, so one
                  // intent sends one message.
                  body: { body, idempotencyKey: crypto.randomUUID() },
                }),
              )
            }
            onSendDraft={(edited) =>
              act(() =>
                api(`/inbox/drafts/${draft?.id ?? ''}/send`, {
                  method: 'POST',
                  body: edited ? { body: edited } : {},
                }),
              )
            }
            onRejectDraft={() =>
              act(() =>
                api(`/inbox/drafts/${draft?.id ?? ''}/reject`, { method: 'POST', body: {} }),
              )
            }
          />
        ) : (
          <section className="pane pane--empty">
            <div className="pane__empty">
              <p style={{ fontSize: 'var(--step-1)', color: 'var(--ink)' }}>
                {conversations.length > 0
                  ? 'Choose someone to answer.'
                  : 'Nothing is waiting for you.'}
              </p>
              <p>
                {alerts.length > 0
                  ? `${String(alerts.length)} conversation${alerts.length === 1 ? '' : 's'} need attention.`
                  : 'Conversations arrive here from WhatsApp and your website chat.'}
              </p>
            </div>
          </section>
        )}

        {selected ? (
          <Aside
            conversation={selected}
            notes={notes}
            busy={busy}
            onAddNote={(body) =>
              act(() =>
                api(`/inbox/conversations/${selected.id}/notes`, {
                  method: 'POST',
                  body: { body },
                }),
              )
            }
            onSummarise={() =>
              act(() => api(`/inbox/conversations/${selected.id}/summary`, { method: 'POST' }))
            }
          />
        ) : (
          <aside className="aside" aria-hidden="true" />
        )}
      </div>

      {problem ? (
        <p className="problem" role="alert">
          {problem}
        </p>
      ) : null}
    </div>
  );
}
