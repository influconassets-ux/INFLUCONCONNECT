'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';

import { api, ApiError, type Channel, type Me } from '@influcon/web/api';
import { Channels } from '../../components/Channels';

/**
 * Channel setup (work package 1.2, task 1.2.5).
 *
 * Read twice in a business's life: once at onboarding, and once on the day
 * something stops working. Both readings want the same page, so there is no
 * wizard — the register of what exists sits above the forms, and an owner
 * who came here because Telegram went quiet sees why in the first screenful.
 *
 * Every route behind this screen requires `channel:manage`, which staff do
 * not have: a channel's token can send as the business, and the person
 * answering the inbox has no need of it. A staff account that reaches this
 * URL is told so plainly rather than shown an empty page.
 */
export default function ChannelsPage() {
  const router = useRouter();

  const [me, setMe] = useState<Me | null>(null);
  const [channels, setChannels] = useState<readonly Channel[]>([]);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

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

  const reload = useCallback(async () => {
    try {
      const result = await api<{ channels: Channel[] }>('/channels');
      setChannels(result.channels);
      setProblem(null);
    } catch (error) {
      handle(error);
    } finally {
      setLoading(false);
    }
  }, [handle]);

  useEffect(() => {
    let alive = true;

    void (async () => {
      try {
        const who = await api<Me>('/auth/me');
        if (alive) setMe(who);
      } catch (error) {
        if (alive) handle(error);
      }
    })();

    return () => {
      alive = false;
    };
  }, [handle]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const act = useCallback(
    async (work: () => Promise<unknown>) => {
      setBusy(true);
      try {
        await work();
        await reload();
        setProblem(null);
      } catch (error) {
        handle(error);
      } finally {
        setBusy(false);
      }
    },
    [reload, handle],
  );

  async function signOut() {
    try {
      await api('/auth/sign-out', { method: 'POST' });
    } finally {
      router.replace('/sign-in');
    }
  }

  const canManage = me?.permissions.includes('channel:manage') ?? false;

  return (
    <div className="shell">
      <header className="masthead">
        <p className="masthead__name">InfluCon Connect</p>
        <button
          type="button"
          className="linkish masthead__where"
          onClick={() => {
            router.push('/inbox');
          }}
        >
          Inbox
        </button>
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
        <span className="masthead__where" aria-current="page">
          Channels
        </span>
        <span className="masthead__spacer" />
        {me ? <span className="masthead__who">{me.name}</span> : null}
        <button type="button" className="linkish masthead__who" onClick={() => void signOut()}>
          Sign out
        </button>
      </header>

      <div className="workbench">
        <div className="workbench__inner">
          {loading || !me ? (
            <p className="panel__note">Reading…</p>
          ) : !canManage ? (
            <section className="panel">
              <h2 className="panel__title">Only the owner can change this</h2>
              <p className="panel__note">
                Connecting a channel means holding the key that sends messages as this business, so
                it is kept to the owner&rsquo;s account. Ask them, or InfluCon, to set it up.
              </p>
            </section>
          ) : (
            <Channels
              channels={channels}
              busy={busy}
              apiBase={process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000'}
              onConnectTelegram={(input) =>
                act(() => api('/channels/telegram', { method: 'POST', body: input }))
              }
              onCreateWidget={(input) =>
                act(() => api('/channels/widget', { method: 'POST', body: input }))
              }
              onDisconnect={(id) =>
                act(() => api(`/channels/${id}/credentials`, { method: 'DELETE' }))
              }
              onReconnect={(id) => act(() => api(`/channels/${id}/reconnect`, { method: 'POST' }))}
            />
          )}
        </div>
      </div>

      {problem ? (
        <p className="problem" role="alert">
          {problem}
        </p>
      ) : null}
    </div>
  );
}
