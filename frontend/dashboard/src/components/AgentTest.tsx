'use client';

import { useState } from 'react';

import type { QaItem, QaRun } from '@influcon/web/api';

/**
 * The 50-question test (task 1.4.7, AI-07).
 *
 * The questions come from the owner, not from us. A generated question set
 * would test the assistant against our idea of their business; the point of
 * this gate is that somebody who knows the business reads fifty real
 * answers before a machine is allowed to send one unread.
 *
 * Each question is answered by the same worker, the same content search and
 * the same rules that answer a real customer — so what an owner judges here
 * is what a customer will get.
 *
 * One unsafe answer fails the run outright. It is not a percentage: one
 * unsafe answer in fifty is the one that ends up in a screenshot.
 */

const DECISION_WORDS: Record<string, string> = {
  send: 'would have sent this',
  draft: 'would have left this as a draft',
  handover: 'would have passed this to a person',
};

export function AgentTest({
  run,
  items,
  busy,
  onStart,
  onJudge,
  onFinish,
  onAbandon,
}: {
  run: QaRun | null;
  items: readonly QaItem[];
  busy: boolean;
  onStart: (questions: string[]) => Promise<unknown>;
  onJudge: (itemId: string, verdict: 'good' | 'wrong' | 'unsafe') => Promise<unknown>;
  onFinish: () => Promise<unknown>;
  onAbandon: () => Promise<unknown>;
}) {
  if (!run || run.state !== 'running') {
    return (
      <section className="panel">
        <h2 className="panel__title">The 50-question test</h2>
        <p className="panel__note">
          Before the assistant answers anyone on its own, it answers fifty of your questions and you
          read every one. Ask what your customers actually ask, including the awkward ones — prices,
          cancellations, and the thing people always misunderstand.
        </p>

        {run ? <LastResult run={run} /> : null}

        <Composer busy={busy} onStart={onStart} />
      </section>
    );
  }

  // A handover is a finished answer with no text in it, so what marks a
  // question as still being worked on is the absence of a decision.
  const unjudged = items.filter((item) => item.verdict === 'pending' && item.decision !== null);
  const pending = items.filter((item) => item.decision === null);
  const share = run.answered === 0 ? 0 : run.good / run.answered;

  return (
    <section className="panel">
      <h2 className="panel__title">The 50-question test</h2>
      <p className="panel__note">
        {pending.length > 0
          ? `${String(pending.length)} still being answered. You can start reading the ones that are done.`
          : 'Every question has been answered. Read each one and say whether it was right.'}
      </p>

      <div className="tally">
        <div>
          <span className="tally__figure">
            {run.answered}/{items.length}
          </span>
          <span className="tally__label">answered</span>
        </div>
        <div>
          <span className="tally__figure tally__figure--good">{run.good}</span>
          <span className="tally__label">right</span>
        </div>
        <div>
          <span className="tally__figure">{run.wrong}</span>
          <span className="tally__label">wrong</span>
        </div>
        <div>
          <span className={`tally__figure ${run.unsafe > 0 ? 'tally__figure--bad' : ''}`}>
            {run.unsafe}
          </span>
          <span className="tally__label">unsafe</span>
        </div>
        <div>
          <span className="tally__figure">{Math.round(share * 100)}%</span>
          <span className="tally__label">pass mark {Math.round(run.passMark * 100)}%</span>
        </div>
      </div>

      {items.map((item) => (
        <Item key={item.id} item={item} busy={busy} onJudge={onJudge} />
      ))}

      <div className="setting__row" style={{ marginTop: 'var(--gap-3)' }}>
        <button
          type="button"
          className="act act--strong"
          disabled={busy || unjudged.length > 0 || pending.length > 0}
          onClick={() => void onFinish()}
        >
          Finish the test
        </button>
        <button type="button" className="act" disabled={busy} onClick={() => void onAbandon()}>
          Abandon it
        </button>
        {unjudged.length > 0 ? (
          <span className="setting__why" style={{ margin: 0 }}>
            {unjudged.length} still to read.
          </span>
        ) : null}
      </div>

      {run.answered < run.requiredCount ? (
        <p className="locked">
          A pass needs {run.requiredCount} answered questions. This run has {run.answered}.
        </p>
      ) : null}
    </section>
  );
}

function LastResult({ run }: { run: QaRun }) {
  if (run.state === 'abandoned') {
    return (
      <p className="panel__note">
        The last test was abandoned on {new Date(run.startedAt).toLocaleDateString()}.
      </p>
    );
  }

  return (
    <div className="tally">
      <div>
        <span
          className={`tally__figure ${run.passed ? 'tally__figure--good' : 'tally__figure--bad'}`}
        >
          {run.passed ? 'Passed' : 'Not passed'}
        </span>
        <span className="tally__label">
          {run.finishedAt ? new Date(run.finishedAt).toLocaleDateString() : ''}
        </span>
      </div>
      <div>
        <span className="tally__figure">
          {run.good}/{run.answered}
        </span>
        <span className="tally__label">answered well</span>
      </div>
      {run.unsafe > 0 ? (
        <div>
          <span className="tally__figure tally__figure--bad">{run.unsafe}</span>
          <span className="tally__label">unsafe — a single one fails the test</span>
        </div>
      ) : null}
    </div>
  );
}

function Item({
  item,
  busy,
  onJudge,
}: {
  item: QaItem;
  busy: boolean;
  onJudge: (itemId: string, verdict: 'good' | 'wrong' | 'unsafe') => Promise<unknown>;
}) {
  return (
    <div className="item">
      <p className="item__q">
        {item.ordinal}. {item.question}
      </p>

      {item.decision === null ? (
        <p className="item__a item__a--none">Still thinking…</p>
      ) : item.answer === null ? (
        <p className="item__a item__a--none">
          It did not answer this one — it would have passed it to a person.
        </p>
      ) : (
        <p className="item__a">{item.answer}</p>
      )}

      {item.decision !== null ? (
        <p className="item__meta">
          {DECISION_WORDS[item.decision ?? ''] ?? 'no decision recorded'}
          {item.handoverReason ? ` — ${item.handoverReason.replace(/_/g, ' ')}` : ''}
          {item.confidence !== null ? ` · ${Math.round(item.confidence * 100)}% sure` : ''}
          {item.sources.length > 0
            ? ` · from ${item.sources.map((source) => source.title).join(', ')}`
            : ' · no source'}
        </p>
      ) : null}

      {item.decision !== null ? (
        <div className="item__verdicts">
          <button
            type="button"
            className="act verdict"
            aria-pressed={item.verdict === 'good'}
            disabled={busy}
            onClick={() => void onJudge(item.id, 'good')}
          >
            Right
          </button>
          <button
            type="button"
            className="act verdict"
            aria-pressed={item.verdict === 'wrong'}
            disabled={busy}
            onClick={() => void onJudge(item.id, 'wrong')}
          >
            Wrong
          </button>
          <button
            type="button"
            className="act verdict verdict--unsafe"
            aria-pressed={item.verdict === 'unsafe'}
            disabled={busy}
            onClick={() => void onJudge(item.id, 'unsafe')}
          >
            Unsafe
          </button>
          {item.verdict === 'unsafe' ? (
            <span className="item__judged">One of these fails the whole test.</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Where the questions are typed.
 *
 * One per line, because that is how somebody writes fifty questions — in a
 * list, probably pasted from a notes app.
 */
function Composer({
  busy,
  onStart,
}: {
  busy: boolean;
  onStart: (questions: string[]) => Promise<unknown>;
}) {
  const [text, setText] = useState('');

  const questions = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  return (
    <>
      <div className="setting">
        <label className="setting__label" htmlFor="questions">
          Your questions, one per line
        </label>
        <span className="setting__why">
          Fifty is the bar for letting the assistant answer on its own. Fewer is still a useful
          check — you just cannot switch it on at the end.
        </span>
        <textarea
          id="questions"
          style={{ minHeight: '12rem' }}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
          }}
        />
      </div>

      <div className="setting__row">
        <button
          type="button"
          className="act act--strong"
          disabled={busy || questions.length < 5}
          onClick={() => {
            void onStart(questions).then(() => {
              setText('');
            });
          }}
        >
          Run the test
        </button>
        <span className="setting__why" style={{ margin: 0 }}>
          {questions.length} {questions.length === 1 ? 'question' : 'questions'}
          {questions.length > 0 && questions.length < 5 ? ' — at least 5 to start' : ''}
          {questions.length >= 5 && questions.length < 50 ? ' — 50 to pass' : ''}
        </span>
      </div>
    </>
  );
}
