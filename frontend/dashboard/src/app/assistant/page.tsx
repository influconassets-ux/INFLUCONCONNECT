'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  api,
  ApiError,
  type AgentSettingsView,
  type KnowledgeSource,
  type Me,
  type Passage,
  type QaItem,
  type QaRun,
  type SiteDiscovery,
  type UnansweredQuestion,
} from '@influcon/web/api';
import { AgentRules } from '../../components/AgentRules';
import { AgentTest } from '../../components/AgentTest';
import { Knowledge, type ReadResult } from '../../components/Knowledge';
import { Unanswered } from '../../components/Unanswered';

/**
 * The assistant's own screen (work package 1.4).
 *
 * One column, read top to bottom, in the order the decisions are actually
 * made: what it may say, how it says it, whether it has proved it can, and
 * what it still cannot answer. The inbox is read standing up between
 * customers; this is read sitting down, once, so it is allowed to be long.
 *
 * While a test is running the screen polls, because fifty model calls take
 * minutes and an owner watching the answers appear is the point. The poll
 * stops the moment the run does.
 */
export default function AssistantPage() {
  const router = useRouter();

  const [me, setMe] = useState<Me | null>(null);
  const [agent, setAgent] = useState<AgentSettingsView | null>(null);
  const [sources, setSources] = useState<readonly KnowledgeSource[]>([]);
  const [unanswered, setUnanswered] = useState<readonly UnansweredQuestion[]>([]);
  const [run, setRun] = useState<QaRun | null>(null);
  const [items, setItems] = useState<readonly QaItem[]>([]);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const runIdRef = useRef<string | null>(null);
  runIdRef.current = run?.id ?? null;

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
      const [settings, content, questions, latest] = await Promise.all([
        api<AgentSettingsView>('/agent'),
        api<{ sources: KnowledgeSource[] }>('/knowledge/sources'),
        api<{ questions: UnansweredQuestion[] }>('/knowledge/unanswered'),
        api<{ run: QaRun | null }>('/agent/test'),
      ]);

      setAgent(settings);
      setSources(content.sources);
      setUnanswered(questions.questions);
      setRun(latest.run);

      if (latest.run) {
        const answers = await api<{ items: QaItem[] }>(`/agent/test/${latest.run.id}/items`);
        setItems(answers.items);
      } else {
        setItems([]);
      }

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

  // Only while a test is running, and only every three seconds: the answers
  // arrive from a queue, not from this request.
  useEffect(() => {
    if (run?.state !== 'running') return undefined;

    const timer = setInterval(() => {
      void reload();
    }, 3_000);

    return () => {
      clearInterval(timer);
    };
  }, [run?.state, reload]);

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

  const loadPassages = useCallback(
    async (id: string): Promise<Passage[]> => {
      try {
        const result = await api<{ passages: Passage[] }>(`/knowledge/sources/${id}/passages`);
        return result.passages;
      } catch (error) {
        handle(error);
        return [];
      }
    },
    [handle],
  );

  /**
   * Ask the API which pages a website has. Errors are thrown on, not
   * swallowed into the page banner: the website panel shows the reason
   * next to the address that caused it, which is where it belongs.
   */
  const discoverSite = useCallback(async (url: string): Promise<SiteDiscovery> => {
    return api<SiteDiscovery>('/knowledge/site', { method: 'POST', body: { url } });
  }, []);

  /**
   * Read the pages the owner picked, one at a time.
   *
   * Sequential on purpose. Each page is somebody else's server being
   * fetched on our behalf, and twenty at once from one address is a thing
   * that gets an IP blocked. A page that fails does not stop the rest —
   * one dead link should not cost the owner the other nineteen pages.
   */
  const readPages = useCallback(
    async (
      urls: readonly string[],
      report: (done: number, url: string) => void,
    ): Promise<ReadResult> => {
      setBusy(true);
      const failed: { url: string; reason: string }[] = [];
      let added = 0;

      try {
        for (const [index, url] of urls.entries()) {
          report(index, url);
          try {
            await api('/knowledge/url', { method: 'POST', body: { url } });
            added += 1;
          } catch (error) {
            if (error instanceof ApiError && error.status === 401) throw error;
            failed.push({
              url,
              reason: error instanceof ApiError ? error.message : 'could not be read',
            });
          }
        }
        report(urls.length, urls[urls.length - 1] ?? '');
        await reload();
        return { added, failed };
      } catch (error) {
        handle(error);
        return { added, failed };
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
        <span className="masthead__where" aria-current="page">
          Assistant
        </span>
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

      <div className="workbench">
        <div className="workbench__inner">
          <p className="workbench__lede">
            The assistant answers your customers from content you have approved, in English, Hindi
            or Hinglish. It never states a price or a policy your content does not contain, and it
            hands a conversation to a person whenever somebody asks for one, complains, or raises
            anything about safety.
          </p>

          {loading ? (
            <p className="panel__note">Reading…</p>
          ) : (
            <>
              {agent ? (
                <AgentRules
                  agent={agent}
                  busy={busy}
                  onSave={(input) => act(() => api('/agent', { method: 'PATCH', body: input }))}
                />
              ) : null}

              <Knowledge
                sources={sources}
                busy={busy}
                loadPassages={loadPassages}
                onAddText={(input) =>
                  act(() => api('/knowledge/text', { method: 'POST', body: input }))
                }
                onAddUrl={(url) =>
                  act(() => api('/knowledge/url', { method: 'POST', body: { url } }))
                }
                onDiscover={discoverSite}
                onReadPages={readPages}
                onApprove={(id) =>
                  act(() => api(`/knowledge/sources/${id}/approve`, { method: 'POST' }))
                }
                onReject={(id, reason) =>
                  act(() =>
                    api(`/knowledge/sources/${id}/reject`, { method: 'POST', body: { reason } }),
                  )
                }
                onArchive={(id) => act(() => api(`/knowledge/sources/${id}`, { method: 'DELETE' }))}
              />

              <AgentTest
                run={run}
                items={items}
                busy={busy}
                onStart={(questions) =>
                  act(() => api('/agent/test', { method: 'POST', body: { questions } }))
                }
                onJudge={(itemId, verdict) =>
                  act(() =>
                    api(`/agent/test/items/${itemId}/judge`, {
                      method: 'POST',
                      body: { verdict },
                    }),
                  )
                }
                onFinish={() =>
                  act(() => api(`/agent/test/${runIdRef.current ?? ''}/finish`, { method: 'POST' }))
                }
                onAbandon={() =>
                  act(() =>
                    api(`/agent/test/${runIdRef.current ?? ''}/abandon`, { method: 'POST' }),
                  )
                }
              />

              <Unanswered
                questions={unanswered}
                busy={busy}
                onAnswer={(id, answer) =>
                  act(() =>
                    api(`/knowledge/unanswered/${id}/answer`, {
                      method: 'POST',
                      body: { answer },
                    }),
                  )
                }
              />
            </>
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
