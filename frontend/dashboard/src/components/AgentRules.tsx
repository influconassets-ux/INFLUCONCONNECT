'use client';

import { useEffect, useState } from 'react';

import type { AgentSettingsView } from '@influcon/web/api';

/**
 * How the assistant behaves (tasks 1.4.4, 1.4.5, 1.4.7).
 *
 * Two of these settings are not preferences, and the screen says so rather
 * than leaving an owner to find out:
 *
 *  - Answering on its own is locked until the 50-question test is passed.
 *    The lock is enforced where a reply is decided, so turning the switch
 *    on early would change nothing a customer sees; a switch that silently
 *    does nothing is worse than one that explains itself.
 *  - Changing the tone, the rules or the models clears the pass. The test
 *    proved something about the assistant as it was. A different assistant
 *    has not been tested.
 */

export function AgentRules({
  agent,
  busy,
  onSave,
}: {
  agent: AgentSettingsView;
  busy: boolean;
  onSave: (input: Partial<AgentSettingsView>) => Promise<unknown>;
}) {
  const [tone, setTone] = useState(agent.tone);
  const [rules, setRules] = useState(agent.systemRules);
  const [limit, setLimit] = useState(agent.confidenceLimit);
  const [maxChars, setMaxChars] = useState(agent.maxReplyChars);

  // The server clears the pass and resets the mode on its own when the tone
  // or the rules change, so re-read rather than keeping a stale form.
  useEffect(() => {
    setTone(agent.tone);
    setRules(agent.systemRules);
    setLimit(agent.confidenceLimit);
    setMaxChars(agent.maxReplyChars);
  }, [agent]);

  const dirty =
    tone !== agent.tone ||
    rules !== agent.systemRules ||
    limit !== agent.confidenceLimit ||
    maxChars !== agent.maxReplyChars;

  const canAutoSend = agent.qaPassedAt !== null && agent.approvedSources > 0;

  return (
    <section className="panel">
      <h2 className="panel__title">How the assistant answers</h2>

      <div className="setting">
        <span className="setting__label" id="mode-label">
          Who sends the reply
        </span>
        <span className="setting__why">
          While the assistant is drafting, every reply waits in the inbox for somebody to send,
          change or bin it. Nothing reaches a customer unread.
        </span>
        <div className="setting__row" role="group" aria-labelledby="mode-label">
          <button
            type="button"
            className="filter"
            aria-pressed={agent.mode === 'draft_only'}
            disabled={busy}
            onClick={() => void onSave({ mode: 'draft_only' })}
          >
            A person sends it
          </button>
          <button
            type="button"
            className="filter"
            aria-pressed={agent.mode === 'auto_send'}
            disabled={busy || !canAutoSend}
            onClick={() => void onSave({ mode: 'auto_send' })}
          >
            The assistant sends it
          </button>
        </div>

        {!canAutoSend ? (
          <p className="locked">
            {agent.approvedSources === 0
              ? 'The assistant has no approved content to answer from yet, so it cannot answer on its own.'
              : 'The assistant answers on its own only after it has passed the 50-question test below.'}
          </p>
        ) : null}
      </div>

      <div className="setting">
        <label className="setting__label" htmlFor="tone">
          How it should sound
        </label>
        <span className="setting__why">
          A sentence, not a style guide. Changing this means the test has to be run again.
        </span>
        <input
          id="tone"
          type="text"
          value={tone}
          onChange={(event) => {
            setTone(event.target.value);
          }}
        />
      </div>

      <div className="setting">
        <label className="setting__label" htmlFor="rules">
          Anything it must never do
        </label>
        <span className="setting__why">
          Your own rules, in your own words. It already refuses medical, legal and financial advice,
          and it never states a price your content does not contain.
        </span>
        <textarea
          id="rules"
          value={rules}
          onChange={(event) => {
            setRules(event.target.value);
          }}
        />
      </div>

      <div className="setting">
        <label className="setting__label" htmlFor="limit">
          How sure it has to be
        </label>
        <span className="setting__why">
          Below this, a reply becomes a draft for a person to check instead of going out. Higher
          means more drafts and fewer mistakes.
        </span>
        <div className="setting__row">
          <input
            id="limit"
            type="number"
            min={0}
            max={1}
            step={0.05}
            value={limit}
            onChange={(event) => {
              setLimit(Number(event.target.value));
            }}
          />
          <span className="setting__why" style={{ margin: 0 }}>
            0 sends everything, 1 sends almost nothing
          </span>
        </div>
      </div>

      <div className="setting">
        <label className="setting__label" htmlFor="maxchars">
          Longest reply
        </label>
        <span className="setting__why">
          In characters. A chat reply that fills the screen is still the wrong answer.
        </span>
        <input
          id="maxchars"
          type="number"
          min={200}
          max={4000}
          step={50}
          value={maxChars}
          onChange={(event) => {
            setMaxChars(Number(event.target.value));
          }}
        />
      </div>

      <div className="setting__row" style={{ marginTop: 'var(--gap-2)' }}>
        <button
          type="button"
          className="act act--strong"
          disabled={busy || !dirty}
          onClick={() =>
            void onSave({
              tone,
              systemRules: rules,
              confidenceLimit: limit,
              maxReplyChars: maxChars,
            })
          }
        >
          Save
        </button>
        {dirty && (tone !== agent.tone || rules !== agent.systemRules) ? (
          <span className="setting__why" style={{ margin: 0 }}>
            Saving this will mean running the test again.
          </span>
        ) : null}
      </div>
    </section>
  );
}
