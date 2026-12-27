'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';

import { LEAD_STAGES, type LeadStage } from '@influcon/shared/lead';

import {
  api,
  ApiError,
  type Lead,
  type LeadColumn,
  type Me,
  type StageChange,
} from '@influcon/web/api';
import { LeadDetail } from '../../components/LeadDetail';
import { orderColumns, Pipeline } from '../../components/Pipeline';

/**
 * The pipeline board (work package 1.5, PRD LD-02).
 *
 * The inbox answers "who needs me now". This answers the question the owner
 * asks at the end of the week: who was going to buy something, and what
 * happened to them.
 *
 * Reading the board needs `conversation:read` and moving a lead needs
 * `lead:write`, exactly as the API has it. A staff member without the
 * second still sees everything — they just get no move controls, rather
 * than buttons that fail.
 */
export default function LeadsPage() {
  const router = useRouter();

  const [me, setMe] = useState<Me | null>(null);
  const [columns, setColumns] = useState<readonly LeadColumn[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [lead, setLead] = useState<Lead | null>(null);
  const [history, setHistory] = useState<readonly StageChange[]>([]);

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

  const loadBoard = useCallback(async () => {
    try {
      const board = await api<{ columns: LeadColumn[] }>('/leads');
      setColumns(board.columns);
      setProblem(null);
    } catch (error) {
      handle(error);
    } finally {
      setLoading(false);
    }
  }, [handle]);

  const loadLead = useCallback(
    async (id: string) => {
      try {
        const [one, past] = await Promise.all([
          api<{ lead: Lead }>(`/leads/${id}`),
          api<{ history: StageChange[] }>(`/leads/${id}/history`),
        ]);
        setLead(one.lead);
        setHistory(past.history);
        setProblem(null);
      } catch (error) {
        handle(error);
      }
    },
    [handle],
  );

  useEffect(() => {
    void (async () => {
      try {
        setMe(await api<Me>('/auth/me'));
      } catch (error) {
        handle(error);
      }
    })();
    void loadBoard();
  }, [handle, loadBoard]);

  useEffect(() => {
    if (selectedId === null) {
      setLead(null);
      setHistory([]);
      return;
    }
    void loadLead(selectedId);
  }, [selectedId, loadLead]);

  /**
   * A move is written, then everything is re-read.
   *
   * The board's counts and the lead's own history both change, and the
   * server is the only thing that knows what the move actually produced —
   * guessing it here would show an owner a stage the database refused.
   */
  async function move(stage: LeadStage, reason: string | null) {
    if (!selectedId) return;
    setBusy(true);
    try {
      await api(`/leads/${selectedId}/stage`, {
        method: 'PATCH',
        body: reason === null ? { stage } : { stage, reason },
      });
      await Promise.all([loadBoard(), loadLead(selectedId)]);
      setProblem(null);
    } catch (error) {
      handle(error);
      throw error;
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    try {
      await api('/auth/sign-out', { method: 'POST' });
    } finally {
      router.replace('/sign-in');
    }
  }

  const canWrite = me?.permissions.includes('lead:write') ?? false;
  const ordered = orderColumns(columns, LEAD_STAGES);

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
        <span className="masthead__where" aria-current="page">
          Leads
        </span>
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

      <div className="columns columns--board" data-reading={selectedId !== null}>
        <Pipeline
          columns={ordered}
          selectedId={selectedId}
          loading={loading}
          onSelect={setSelectedId}
        />

        {lead ? (
          <LeadDetail
            lead={lead}
            history={history}
            busy={busy}
            canWrite={canWrite}
            onMove={move}
            onOpenConversation={(conversationId) => {
              router.push(`/inbox?conversation=${conversationId}`);
            }}
            onClose={() => {
              setSelectedId(null);
            }}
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
