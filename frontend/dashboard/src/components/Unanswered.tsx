'use client';

import { useState } from 'react';

import type { UnansweredQuestion } from '@influcon/web/api';
import { shortSince } from '@influcon/web/time';

/**
 * What customers asked and the assistant could not answer (task 1.4.8,
 * AI-08).
 *
 * Ordered by how often each was asked, because this list is read for one
 * purpose: finding the gap worth filling first. Answering one here writes
 * it straight into the content — and that still waits for approval, like
 * everything else, because marking the question answered before the
 * assistant can actually say it would be a lie.
 */
export function Unanswered({
  questions,
  busy,
  onAnswer,
}: {
  questions: readonly UnansweredQuestion[];
  busy: boolean;
  onAnswer: (id: string, answer: string) => Promise<unknown>;
}) {
  return (
    <section className="panel">
      <h2 className="panel__title">Questions it could not answer</h2>
      <p className="panel__note">
        Each of these reached a person instead of being answered. Answer one here and it becomes
        content the assistant can use — once you approve it.
      </p>

      {questions.length === 0 ? (
        <p className="panel__note">
          Nothing here. Either the assistant is answering everything, or nobody has asked it
          anything yet.
        </p>
      ) : (
        <div className="rows">
          {questions.map((question) => (
            <Row key={question.id} question={question} busy={busy} onAnswer={onAnswer} />
          ))}
        </div>
      )}
    </section>
  );
}

function Row({
  question,
  busy,
  onAnswer,
}: {
  question: UnansweredQuestion;
  busy: boolean;
  onAnswer: (id: string, answer: string) => Promise<unknown>;
}) {
  const [answer, setAnswer] = useState('');
  const [open, setOpen] = useState(false);

  return (
    <div className={`row ${question.occurrences > 1 ? 'row--waiting' : ''}`}>
      <div className="row__main">
        <span className="row__name">{question.question}</span>
        <span className="row__meta">
          asked {question.occurrences} {question.occurrences === 1 ? 'time' : 'times'} · last{' '}
          {shortSince(question.lastSeenAt)} ago
          {question.language !== 'en' ? ` · ${question.language}` : ''}
        </span>

        {open ? (
          <div className="setting" style={{ borderBottom: 0 }}>
            <label className="setting__label" htmlFor={`a-${question.id}`}>
              The answer
            </label>
            <span className="setting__why">
              Write it as you would say it to the customer. It is saved with the question, and you
              approve it before the assistant uses it.
            </span>
            <textarea
              id={`a-${question.id}`}
              value={answer}
              onChange={(event) => {
                setAnswer(event.target.value);
              }}
            />
            <div className="setting__row" style={{ marginTop: 'var(--gap-2)' }}>
              <button
                type="button"
                className="act act--strong"
                disabled={busy || answer.trim().length === 0}
                onClick={() => {
                  void onAnswer(question.id, answer.trim()).then(() => {
                    setAnswer('');
                    setOpen(false);
                  });
                }}
              >
                Save the answer
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <div className="row__acts">
        <button
          type="button"
          className="act"
          onClick={() => {
            setOpen((was) => !was);
          }}
        >
          {open ? 'Cancel' : 'Answer it'}
        </button>
      </div>
    </div>
  );
}
