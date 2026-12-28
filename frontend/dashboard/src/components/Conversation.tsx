'use client';

import { useEffect, useRef, useState, Fragment } from 'react';

import type { Conversation, Draft, TranscriptMessage, WindowStatus } from '@influcon/web/api';
import {
  channelName,
  clockTime,
  dayLabel,
  displayName,
  handoverWords,
  shortDuration,
} from '@influcon/web/time';

/**
 * One conversation.
 *
 * Who is speaking is carried by ink colour and a named column, not by
 * chat bubbles pushed to alternate sides. Three parties talk here —
 * customer, assistant, staff — and bubbles only distinguish two.
 *
 * The band across the top is the loud element of the whole interface, and
 * deliberately so: while a person holds a conversation the assistant is
 * silent, so the screen says so continuously, and says when it will stop
 * holding. That countdown is the answer to "what if I get pulled away?" —
 * the customer is not left waiting on someone who has gone.
 */

interface Props {
  readonly conversation: Conversation;
  readonly messages: readonly TranscriptMessage[];
  readonly draft: Draft | null;
  readonly window: WindowStatus | null;
  readonly autoReturnMinutes: number;
  readonly autoReturnOn: boolean;
  readonly busy: boolean;
  readonly onTakeOver: () => void;
  readonly onHandBack: () => void;
  readonly onClose: () => void;
  readonly onReply: (body: string) => Promise<void>;
  readonly onSendDraft: (edited?: string) => Promise<void>;
  readonly onRejectDraft: () => Promise<void>;
  readonly onBack: () => void;
}

export function ConversationPane({
  conversation,
  messages,
  draft,
  window: serviceWindow,
  autoReturnMinutes,
  autoReturnOn,
  busy,
  onTakeOver,
  onHandBack,
  onClose,
  onReply,
  onSendDraft,
  onRejectDraft,
  onBack,
}: Props) {
  const held = conversation.state === 'staff_handling';
  const closed = conversation.state === 'closed';
  /**
   * The assistant stopped on its own: it found no approved content, or it
   * wrote a figure nobody approved. Nobody is holding the conversation,
   * so the header showed "Take over" — and taking it over is the opposite
   * of what the owner wants once they have added the missing page.
   */
  const paused = !held && !closed && !conversation.aiEnabled;
  const name = displayName(conversation.contactName, conversation.channelKind);

  return (
    <section className="pane" aria-label={`Conversation with ${name}`}>
      <header className="pane__head">
        <button type="button" className="act act--quiet" onClick={onBack} data-back>
          Back
        </button>
        <h2 className="pane__name">{name}</h2>
        <span className="pane__sub">{channelName(conversation.channelKind)}</span>

        <div className="pane__actions">
          {closed ? null : held ? (
            <button type="button" className="act" onClick={onHandBack} disabled={busy}>
              Hand back to the assistant
            </button>
          ) : paused ? (
            <>
              <button
                type="button"
                className="act act--strong"
                onClick={onHandBack}
                disabled={busy}
              >
                Let the assistant answer again
              </button>
              <button type="button" className="act" onClick={onTakeOver} disabled={busy}>
                Take over
              </button>
            </>
          ) : (
            <button type="button" className="act act--strong" onClick={onTakeOver} disabled={busy}>
              Take over
            </button>
          )}
          {closed ? null : (
            <button type="button" className="act act--quiet" onClick={onClose} disabled={busy}>
              Close
            </button>
          )}
        </div>
      </header>

      {held ? (
        <HoldingBand
          conversation={conversation}
          autoReturnMinutes={autoReturnMinutes}
          autoReturnOn={autoReturnOn}
          busy={busy}
          onHandBack={onHandBack}
        />
      ) : paused ? (
        <PausedBand conversation={conversation} busy={busy} onHandBack={onHandBack} />
      ) : (
        <div style={{ display: 'none' }} />
      )}

      <Transcript messages={messages} />

      <div>
        {draft ? (
          <DraftBlock draft={draft} busy={busy} onSend={onSendDraft} onReject={onRejectDraft} />
        ) : null}
        <Composer window={serviceWindow} closed={closed} busy={busy} onReply={onReply} />
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */

/**
 * The assistant stopped by itself, and nobody is holding the conversation.
 *
 * Without this the screen said nothing at all: the header offered "Take
 * over", which is what it offers when the assistant is working normally,
 * and the owner had no way to tell a quiet assistant from a working one.
 * The usual reason is that the question had no approved answer, which is
 * something the owner can fix in a minute — so say what happened, and put
 * the way back next to it.
 */
function PausedBand({
  conversation,
  busy,
  onHandBack,
}: {
  conversation: Conversation;
  busy: boolean;
  onHandBack: () => void;
}) {
  return (
    <div className="band band--paused" role="status">
      <p className="band__text">
        The assistant stopped answering this one
        {conversation.handoverReason ? ` — ${handoverWords(conversation.handoverReason)}` : ''}. It
        is waiting for a person.
      </p>

      <span className="band__countdown">
        {conversation.handoverReason === 'no_source'
          ? 'Add the missing answer under Assistant, then let it try again.'
          : 'Reply yourself, or let the assistant try again.'}
      </span>

      <span className="band__spacer" />

      <button type="button" className="act act--onband" onClick={onHandBack} disabled={busy}>
        Let the assistant answer again
      </button>
    </div>
  );
}

function HoldingBand({
  conversation,
  autoReturnMinutes,
  autoReturnOn,
  busy,
  onHandBack,
}: {
  conversation: Conversation;
  autoReturnMinutes: number;
  autoReturnOn: boolean;
  busy: boolean;
  onHandBack: () => void;
}) {
  const remaining = useCountdown(conversation.awaitingReplySince, autoReturnMinutes);
  const sensitive = conversation.releaseNeedsPerson;
  const waiting = conversation.awaitingReplySince !== null;

  return (
    <div className={sensitive ? 'band band--sensitive' : 'band'} role="status">
      <p className="band__text">
        You are answering this. The assistant will not reply while you hold it
        {conversation.handoverReason ? ` — ${handoverWords(conversation.handoverReason)}.` : '.'}
      </p>

      <span className="band__countdown">
        {sensitive
          ? 'This one stays with a person until you hand it back.'
          : !autoReturnOn
            ? 'It stays with you until you hand it back.'
            : waiting && remaining !== null
              ? remaining > 0
                ? `Goes back to the assistant in ${shortDuration(remaining)} if you do not reply.`
                : 'Going back to the assistant now.'
              : 'It stays with you while nobody is waiting on a reply.'}
      </span>

      <span className="band__spacer" />

      <button type="button" className="act act--onband" onClick={onHandBack} disabled={busy}>
        Hand back now
      </button>
    </div>
  );
}

/**
 * Tick once a second so the countdown is honest.
 *
 * It counts from when the customer started waiting, which is what the
 * server's sweep measures too — a countdown that disagreed with the thing
 * it is predicting would be worse than no countdown.
 */
function useCountdown(since: string | null, minutes: number): number | null {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!since) return;
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1_000);
    return () => {
      clearInterval(timer);
    };
  }, [since]);

  if (!since) return null;
  const started = new Date(since).getTime();
  if (Number.isNaN(started)) return null;
  return started + minutes * 60_000 - now;
}

/* -------------------------------------------------------------------------- */

function Transcript({ messages }: { messages: readonly TranscriptMessage[] }) {
  const foot = useRef<HTMLDivElement>(null);

  useEffect(() => {
    foot.current?.scrollIntoView({ block: 'end' });
  }, [messages]);

  if (messages.length === 0) {
    return (
      <div className="transcript">
        <p className="pane__empty">Nothing has been said yet.</p>
      </div>
    );
  }

  let lastDay = '';

  return (
    <div className="transcript">
      {messages.map((message) => {
        const day = dayLabel(message.createdAt);
        const newDay = day !== lastDay;
        lastDay = day;

        return (
          <Fragment key={message.id}>
            {newDay ? (
              <p className="turn turn--system">
                <span className="turn__by" />
                <span className="turn__said">{day}</span>
              </p>
            ) : null}
            <Turn message={message} />
          </Fragment>
        );
      })}
      <div ref={foot} />
    </div>
  );
}

function Turn({ message }: { message: TranscriptMessage }) {
  const voice = voiceOf(message);

  return (
    <p className={`turn turn--${voice.tone}`}>
      <span className="turn__by">
        {voice.who}
        <br />
        {clockTime(message.createdAt)}
      </span>
      <span>
        <span className="turn__said">{message.body ?? '(attachment)'}</span>
        {voice.note ? (
          <span className={voice.failed ? 'turn__meta turn__meta--failed' : 'turn__meta'}>
            {voice.note}
          </span>
        ) : null}
      </span>
    </p>
  );
}

function voiceOf(message: TranscriptMessage): {
  who: string;
  tone: 'customer' | 'assistant' | 'staff' | 'system';
  note: string | null;
  failed: boolean;
} {
  if (message.direction === 'inbound') {
    return { who: 'Customer', tone: 'customer', note: null, failed: false };
  }

  const delivery =
    message.deliveryStatus === 'failed'
      ? 'Not delivered'
      : message.deliveryStatus === 'pending'
        ? 'Sending'
        : message.deliveryStatus === 'read'
          ? 'Read'
          : message.deliveryStatus === 'delivered'
            ? 'Delivered'
            : 'Sent';

  const failed = message.deliveryStatus === 'failed';

  switch (message.kind) {
    case 'ai_reply':
      return {
        who: 'Assistant',
        tone: 'assistant',
        note:
          message.confidence !== null
            ? `${delivery} · confidence ${(message.confidence * 100).toFixed(0)}%`
            : delivery,
        failed,
      };
    case 'staff_reply':
      return { who: 'You', tone: 'staff', note: delivery, failed };
    case 'template':
      return { who: 'Template', tone: 'staff', note: delivery, failed };
    default:
      return { who: '', tone: 'system', note: null, failed: false };
  }
}

/* -------------------------------------------------------------------------- */

function DraftBlock({
  draft,
  busy,
  onSend,
  onReject,
}: {
  draft: Draft;
  busy: boolean;
  onSend: (edited?: string) => Promise<void>;
  onReject: () => Promise<void>;
}) {
  const [text, setText] = useState(draft.body);

  useEffect(() => {
    setText(draft.body);
  }, [draft.id, draft.body]);

  const edited = text.trim() !== draft.body.trim();

  return (
    <div className="draft">
      <div className="draft__head">
        <strong style={{ fontWeight: 600 }}>The assistant suggests</strong>
        {draft.confidence !== null ? (
          <span>confidence {(draft.confidence * 100).toFixed(0)}%</span>
        ) : null}
        <span>
          {draft.sourceChunkIds.length > 0
            ? `${String(draft.sourceChunkIds.length)} source${draft.sourceChunkIds.length === 1 ? '' : 's'}`
            : 'no source'}
        </span>
      </div>

      <textarea
        className="draft__body"
        value={text}
        aria-label="Suggested reply"
        onChange={(event) => {
          setText(event.target.value);
        }}
        disabled={busy}
      />

      <div className="draft__actions">
        <button
          type="button"
          className="act act--assist"
          disabled={busy || text.trim().length === 0}
          onClick={() => {
            void onSend(edited ? text.trim() : undefined);
          }}
        >
          {edited ? 'Send my version' : 'Send as written'}
        </button>
        <button
          type="button"
          className="act act--quiet"
          disabled={busy}
          onClick={() => {
            void onReject();
          }}
        >
          Discard
        </button>
        {edited ? <span className="pane__sub">Your edit is kept for review.</span> : null}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */

function Composer({
  window: serviceWindow,
  closed,
  busy,
  onReply,
}: {
  window: WindowStatus | null;
  closed: boolean;
  busy: boolean;
  onReply: (body: string) => Promise<void>;
}) {
  const [text, setText] = useState('');
  const shut = serviceWindow?.applies === true && !serviceWindow.open;
  const canSend = !closed && !shut && text.trim().length > 0 && !busy;

  async function send() {
    if (!canSend) return;
    const body = text.trim();
    setText('');
    try {
      await onReply(body);
    } catch {
      // Put the words back: losing what someone typed is unforgivable in a
      // tool used between customers.
      setText(body);
    }
  }

  if (closed) {
    return (
      <div className="composer">
        <p className="composer__window">
          This conversation is closed. It reopens on its own if the customer writes again.
        </p>
      </div>
    );
  }

  return (
    <div className="composer">
      {shut ? (
        <div className="composer__shut">
          <p>
            More than 24 hours have passed since this customer last wrote, so WhatsApp does not
            allow a free reply.
          </p>
          <p>Send an approved template to start the conversation again.</p>
        </div>
      ) : null}

      <textarea
        className="composer__box"
        placeholder={shut ? 'Free replies are closed for now' : 'Write a reply'}
        aria-label="Your reply"
        value={text}
        disabled={shut || busy}
        onChange={(event) => {
          setText(event.target.value);
        }}
        onKeyDown={(event) => {
          // Enter sends; Shift+Enter makes a new line. This is used one
          // handed, quickly, by people who expect it to behave like
          // WhatsApp — because WhatsApp is what they use all day.
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void send();
          }
        }}
      />

      <div className="composer__foot">
        <button
          type="button"
          className="act act--strong"
          disabled={!canSend}
          onClick={() => {
            void send();
          }}
        >
          Send reply
        </button>
        <WindowNote window={serviceWindow} />
      </div>
    </div>
  );
}

function WindowNote({ window: serviceWindow }: { window: WindowStatus | null }) {
  if (!serviceWindow?.applies || !serviceWindow.open || !serviceWindow.expiresAt) {
    return <span className="composer__window">Shift and Enter makes a new line.</span>;
  }

  const left = new Date(serviceWindow.expiresAt).getTime() - Date.now();

  return (
    <span
      className={
        serviceWindow.closingSoon
          ? 'composer__window composer__window--closing'
          : 'composer__window'
      }
    >
      {shortDuration(left)} left to reply freely
    </span>
  );
}
