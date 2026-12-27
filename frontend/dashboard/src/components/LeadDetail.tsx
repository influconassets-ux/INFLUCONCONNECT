'use client';

import { useEffect, useState } from 'react';

import { LEAD_STAGES, reviewStageMove, type LeadStage } from '@influcon/shared/lead';

import type { Lead, StageChange } from '@influcon/web/api';
import { clockTime, dayLabel, shortSince, signalWords, stageName } from '@influcon/web/time';

/**
 * One lead, and what can be done with it.
 *
 * The score is the reason this pane exists. A board that says "hot" and
 * nothing else asks an owner to trust it; the rules in `@influcon/shared`
 * keep the customer's own words beside every signal they counted, so this
 * shows them. An owner who disagrees can see exactly which sentence the
 * assistant read and decide for themselves.
 *
 * Moving a lead uses `reviewStageMove`, the same function the API calls
 * before it writes. That matters more than saving a round trip: the board
 * can refuse in the same words the server would, and say why, rather than
 * offering a move that fails. One rule, stated once, read in two places.
 */

interface Props {
  readonly lead: Lead;
  readonly history: readonly StageChange[];
  readonly busy: boolean;
  readonly canWrite: boolean;
  readonly onMove: (stage: LeadStage, reason: string | null) => Promise<void>;
  readonly onOpenConversation: (conversationId: string) => void;
  readonly onClose: () => void;
}

export function LeadDetail({
  lead,
  history,
  busy,
  canWrite,
  onMove,
  onOpenConversation,
  onClose,
}: Props) {
  const [wanted, setWanted] = useState<LeadStage | null>(null);
  const [reason, setReason] = useState('');

  // A different lead is a different decision; never carry a half-typed
  // reason from one customer onto another.
  useEffect(() => {
    setWanted(null);
    setReason('');
  }, [lead.id]);

  const review = wanted ? reviewStageMove(lead.stage, wanted) : null;
  const needsReason = review?.needsReason ?? false;
  const ready = wanted !== null && (review?.allowed ?? false) && (!needsReason || reason.trim());

  async function commit() {
    if (!wanted || !ready) return;
    const text = needsReason ? reason.trim() : null;
    try {
      await onMove(wanted, text);
      setWanted(null);
      setReason('');
    } catch {
      // The page shows the problem; keep what was typed so it can be retried.
    }
  }

  return (
    <aside className="aside" aria-label={`Lead: ${lead.contactName ?? 'unnamed contact'}`}>
      <section className="aside__section">
        <div className="lead__top">
          <h3 className="aside__title" style={{ margin: 0 }}>
            {lead.contactName ?? 'Unnamed contact'}
          </h3>
          <button type="button" className="linkish" onClick={onClose}>
            Close
          </button>
        </div>

        <dl className="facts">
          <dt>Wants</dt>
          <dd>{lead.need ?? 'Not said yet'}</dd>

          <dt>Stage</dt>
          <dd>
            {stageName(lead.stage)} · {shortSince(lead.stageChangedAt)}
          </dd>

          <dt>Came from</dt>
          <dd>{lead.source ?? 'Not recorded'}</dd>

          <dt>Looked after by</dt>
          <dd>{lead.assignedToName ?? 'Nobody yet'}</dd>

          {lead.lostReason ? (
            <>
              <dt>Lost because</dt>
              <dd>{lead.lostReason}</dd>
            </>
          ) : null}
        </dl>

        {lead.conversationId ? (
          <button
            type="button"
            className="act"
            onClick={() => {
              onOpenConversation(lead.conversationId ?? '');
            }}
          >
            Read the conversation
          </button>
        ) : null}
      </section>

      <Score lead={lead} />

      {canWrite ? (
        <section className="aside__section">
          <h3 className="aside__title">Move this lead</h3>

          <div className="stages" role="group" aria-label="Move to stage">
            {LEAD_STAGES.filter((stage) => stage !== lead.stage).map((stage) => (
              <button
                key={stage}
                type="button"
                className="act act--quiet"
                aria-pressed={wanted === stage}
                disabled={busy}
                onClick={() => {
                  setWanted(wanted === stage ? null : stage);
                  setReason('');
                }}
              >
                {stageName(stage)}
              </button>
            ))}
          </div>

          {review && !review.allowed ? (
            <p className="lead__refusal" role="status">
              {review.because}
            </p>
          ) : null}

          {review?.allowed && needsReason ? (
            <>
              <p className="lead__why">{review.because}</p>
              <textarea
                className="note__box"
                placeholder="Why was it lost? Too expensive, went elsewhere, no longer needed…"
                aria-label="Why this lead was lost"
                value={reason}
                disabled={busy}
                onChange={(event) => {
                  setReason(event.target.value);
                }}
              />
            </>
          ) : null}

          {review?.allowed ? (
            <button
              type="button"
              className="act act--strong"
              style={{ marginTop: '0.5rem' }}
              disabled={busy || !ready}
              onClick={() => {
                void commit();
              }}
            >
              Move to {stageName(wanted ?? lead.stage)}
            </button>
          ) : null}
        </section>
      ) : null}

      <History history={history} />
    </aside>
  );
}

/**
 * Why the assistant scored it this way.
 *
 * The weight is shown next to each signal because the reason is a sum, and
 * a sum an owner cannot add up themselves is just an assertion.
 */
function Score({ lead }: { readonly lead: Lead }) {
  return (
    <section className="aside__section">
      <h3 className="aside__title">How warm it looks</h3>

      {lead.score ? (
        <p className="lead__score" data-score={lead.score}>
          {lead.score}
          {lead.scoreWeight === null ? null : (
            <span className="lead__weight">{lead.scoreWeight} points</span>
          )}
        </p>
      ) : (
        <p style={{ margin: '0 0 0.5rem', fontSize: 'var(--step--1)', color: 'var(--ink-2)' }}>
          Not scored yet.
        </p>
      )}

      {lead.scoreReason ? <p className="lead__reason">{lead.scoreReason}</p> : null}

      {lead.signals.length > 0 ? (
        <ul className="signals">
          {lead.signals.map((signal, index) => (
            <li className="signal" key={`${signal.kind}-${String(index)}`}>
              <span className="signal__what">
                {signalWords(signal.kind)}
                <span className="signal__weight">
                  {signal.weight > 0 ? `+${String(signal.weight)}` : String(signal.weight)}
                </span>
              </span>
              <q className="signal__quote">{signal.quote}</q>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function History({ history }: { readonly history: readonly StageChange[] }) {
  return (
    <section className="aside__section">
      <h3 className="aside__title">What has happened</h3>

      {history.length === 0 ? (
        <p style={{ margin: 0, fontSize: 'var(--step--1)', color: 'var(--ink-3)' }}>
          Nothing moved yet.
        </p>
      ) : (
        <ul className="notes">
          {history.map((change, index) => (
            <li className="note" key={`${change.movedAt}-${String(index)}`}>
              {change.fromStage
                ? `${stageName(change.fromStage)} → ${stageName(change.toStage)}`
                : `Opened as ${stageName(change.toStage)}`}
              {change.reason ? <span className="note__reason">{change.reason}</span> : null}
              <span className="note__when">
                {change.movedByName ?? 'The assistant'} · {dayLabel(change.movedAt)} at{' '}
                {clockTime(change.movedAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
