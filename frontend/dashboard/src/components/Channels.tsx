'use client';

import { useState } from 'react';

import type { Channel } from '@influcon/web/api';
import { channelName, shortSince } from '@influcon/web/time';

/**
 * The ways customers reach a business (work package 1.2, CH-01 and CH-02).
 *
 * Two things live here and they are kept apart on purpose. The register at
 * the top is what exists and whether it is working — the question an owner
 * asks when a customer says "I messaged you and nobody replied". The forms
 * below are the one-time setup, which is read once and then never again.
 *
 * Nothing on this screen can show a token. The API has no route that returns
 * one; a token goes in, is sealed against the row it belongs to, and the only
 * thing that comes back out is whether it is there.
 */

const STATE_WORDS: Record<string, string> = {
  connected: 'Working',
  connecting: 'Finishing setup',
  disconnected: 'Turned off',
  error: 'Not working',
};

/** Statuses that earn the red margin rule, as in the inbox. */
const NEEDS_ATTENTION = new Set(['error', 'disconnected']);

export function Channels({
  channels,
  busy,
  apiBase,
  onConnectTelegram,
  onCreateWidget,
  onDisconnect,
  onReconnect,
}: {
  channels: readonly Channel[];
  busy: boolean;
  apiBase: string;
  onConnectTelegram: (input: { botToken: string; displayName?: string }) => Promise<unknown>;
  onCreateWidget: (input: { displayName: string; allowedOrigins: string[] }) => Promise<unknown>;
  onDisconnect: (id: string) => Promise<unknown>;
  onReconnect: (id: string) => Promise<unknown>;
}) {
  return (
    <>
      <section className="panel">
        <h2 className="panel__title">Where your customers write to you</h2>
        <p className="panel__note">
          Every message the assistant answers arrives through one of these. If a customer says they
          wrote and heard nothing, this is the first place to look.
        </p>

        {channels.length === 0 ? (
          <p className="panel__note">
            Nothing connected yet. Set up Telegram or the chat box for your website below, and this
            register will fill in.
          </p>
        ) : (
          <div className="rows">
            {channels.map((channel) => (
              <ChannelRow
                key={channel.id}
                channel={channel}
                busy={busy}
                apiBase={apiBase}
                onDisconnect={onDisconnect}
                onReconnect={onReconnect}
              />
            ))}
          </div>
        )}
      </section>

      <section className="panel">
        <h2 className="panel__title">Add a way in</h2>
        <p className="panel__note">
          One setup per business. Whatever you connect here belongs to this business alone — it
          cannot be connected to another at the same time.
        </p>
        <Adder busy={busy} onConnectTelegram={onConnectTelegram} onCreateWidget={onCreateWidget} />
      </section>
    </>
  );
}

// --- One line of the register ------------------------------------------------

function ChannelRow({
  channel,
  busy,
  apiBase,
  onDisconnect,
  onReconnect,
}: {
  channel: Channel;
  busy: boolean;
  apiBase: string;
  onDisconnect: (id: string) => Promise<unknown>;
  onReconnect: (id: string) => Promise<unknown>;
}) {
  const [showing, setShowing] = useState(false);

  const attention = NEEDS_ATTENTION.has(channel.status);
  const name = channel.displayName ?? channelName(channel.kind);

  return (
    <div className={`row${attention ? ' row--attention' : ''}`}>
      <div className="row__main">
        <span className="row__name">{name}</span>
        <span className="row__meta">
          {channelName(channel.kind)}
          {' · '}
          <span className={stateClass(channel.status)}>
            {STATE_WORDS[channel.status] ?? channel.status}
          </span>
          {channel.lastInboundAt
            ? ` · last message ${shortSince(channel.lastInboundAt)} ago`
            : null}
          {!channel.lastInboundAt && channel.status === 'connected'
            ? ' · nothing received yet'
            : null}
        </span>

        {/* The operator-facing reason, shown rather than hidden: an owner who
            cannot see why a channel stopped will call support instead. */}
        {channel.lastError ? <span className="row__fault">{channel.lastError}</span> : null}

        {channel.kind === 'web_widget' && channel.widgetPublicKey ? (
          <WidgetSnippet
            apiBase={apiBase}
            publicKey={channel.widgetPublicKey}
            origins={channel.allowedOrigins}
            showing={showing}
            onToggle={() => {
              setShowing((open) => !open);
            }}
          />
        ) : null}
      </div>

      <div className="row__acts">
        {/* Retrying needs no token: the one we hold is almost never the
            reason a channel broke. */}
        {channel.kind === 'telegram' && channel.hasCredentials && attention ? (
          <button
            type="button"
            className="act"
            disabled={busy}
            onClick={() => {
              void onReconnect(channel.id);
            }}
          >
            Try again
          </button>
        ) : null}
        {channel.hasCredentials ? (
          <button
            type="button"
            className="act act--quiet"
            disabled={busy}
            onClick={() => {
              if (
                window.confirm(
                  `Turn off ${name}? Customers can still see the conversation, but the assistant will stop answering here until you connect it again.`,
                )
              ) {
                void onDisconnect(channel.id);
              }
            }}
          >
            Turn off
          </button>
        ) : null}
      </div>
    </div>
  );
}

function WidgetSnippet({
  apiBase,
  publicKey,
  origins,
  showing,
  onToggle,
}: {
  apiBase: string;
  publicKey: string;
  origins: readonly string[];
  showing: boolean;
  onToggle: () => void;
}) {
  const snippet = `<script src="${apiBase}/widget/embed/${publicKey}.js" defer></script>`;

  return (
    <>
      <span className="row__meta">
        {origins.length > 0 ? `Allowed on ${origins.join(', ')}` : 'No websites allowed yet'}
      </span>
      <button type="button" className="linkish row__more" onClick={onToggle}>
        {showing ? 'Hide the code' : 'Show the code for your website'}
      </button>
      {showing ? (
        <>
          <p className="row__meta">
            Give this one line to whoever looks after the website. It goes just before the closing
            <code> &lt;/body&gt;</code> tag on every page the chat box should appear on.
          </p>
          <pre className="snippet">{snippet}</pre>
        </>
      ) : null}
    </>
  );
}

// --- Setup -------------------------------------------------------------------

type Tab = 'telegram' | 'widget';

function Adder({
  busy,
  onConnectTelegram,
  onCreateWidget,
}: {
  busy: boolean;
  onConnectTelegram: (input: { botToken: string; displayName?: string }) => Promise<unknown>;
  onCreateWidget: (input: { displayName: string; allowedOrigins: string[] }) => Promise<unknown>;
}) {
  const [tab, setTab] = useState<Tab>('telegram');

  return (
    <div className="adder">
      <div className="adder__tabs">
        <button
          type="button"
          className={`act${tab === 'telegram' ? ' act--strong' : ''}`}
          onClick={() => {
            setTab('telegram');
          }}
        >
          Telegram
        </button>
        <button
          type="button"
          className={`act${tab === 'widget' ? ' act--strong' : ''}`}
          onClick={() => {
            setTab('widget');
          }}
        >
          Chat box on your website
        </button>
      </div>

      {tab === 'telegram' ? (
        <TelegramForm busy={busy} onConnect={onConnectTelegram} />
      ) : (
        <WidgetForm busy={busy} onCreate={onCreateWidget} />
      )}
    </div>
  );
}

function TelegramForm({
  busy,
  onConnect,
}: {
  busy: boolean;
  onConnect: (input: { botToken: string; displayName?: string }) => Promise<unknown>;
}) {
  const [botToken, setBotToken] = useState('');
  const [displayName, setDisplayName] = useState('');

  const ready = /^[0-9]{5,20}:[A-Za-z0-9_-]{20,}$/.test(botToken.trim());

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        void onConnect({
          botToken: botToken.trim(),
          ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
        }).then(() => {
          // Cleared whether or not it worked: a token left in a form field is
          // a token on a screen somebody can walk past.
          setBotToken('');
          setDisplayName('');
        });
      }}
    >
      <p className="panel__note">
        Your customers message your own Telegram account, under your own name and photo — not
        InfluCon&rsquo;s. Telegram calls it a bot, and you make it yourself:
      </p>

      <ol className="steps">
        <li>
          In Telegram, search for <strong>@BotFather</strong> and open the chat.
        </li>
        <li>
          Send <strong>/newbot</strong>.
        </li>
        <li>Give it your business name, then a username ending in &ldquo;bot&rdquo;.</li>
        <li>BotFather replies with a long code. Paste it below.</li>
      </ol>

      <div className="field">
        <label htmlFor="bot-token">The code from BotFather</label>
        <input
          id="bot-token"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="1234567890:AAE..."
          value={botToken}
          onChange={(event) => {
            setBotToken(event.target.value);
          }}
        />
      </div>

      <div className="field">
        <label htmlFor="bot-name">What to call it here (optional)</label>
        <input
          id="bot-name"
          type="text"
          placeholder="Taken from Telegram if you leave this empty"
          value={displayName}
          onChange={(event) => {
            setDisplayName(event.target.value);
          }}
        />
      </div>

      <p className="panel__note">
        The code is stored locked and is never shown again, here or anywhere else. If you ever lose
        it, BotFather can issue a new one.
      </p>

      <button type="submit" className="act act--strong" disabled={busy || !ready}>
        Connect Telegram
      </button>
      {botToken.trim().length > 0 && !ready ? (
        <p className="row__fault">
          That does not look like a BotFather code. It is a long number, a colon, then about 35
          letters and digits.
        </p>
      ) : null}
    </form>
  );
}

function WidgetForm({
  busy,
  onCreate,
}: {
  busy: boolean;
  onCreate: (input: { displayName: string; allowedOrigins: string[] }) => Promise<unknown>;
}) {
  const [displayName, setDisplayName] = useState('');
  const [origins, setOrigins] = useState('');

  const parsed = origins
    .split(/[\s,]+/)
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  const ready = displayName.trim().length > 0 && parsed.length > 0;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        void onCreate({ displayName: displayName.trim(), allowedOrigins: parsed }).then(() => {
          setDisplayName('');
          setOrigins('');
        });
      }}
    >
      <p className="panel__note">
        A chat box in the corner of your own website. Visitors do not have to install anything, and
        they can write without giving a phone number.
      </p>

      <div className="field">
        <label htmlFor="widget-name">What to call it here</label>
        <input
          id="widget-name"
          type="text"
          placeholder="Website chat"
          value={displayName}
          onChange={(event) => {
            setDisplayName(event.target.value);
          }}
        />
      </div>

      <div className="field">
        <label htmlFor="widget-origins">Which websites may show it</label>
        <input
          id="widget-origins"
          type="text"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="https://yoursalon.in"
          value={origins}
          onChange={(event) => {
            setOrigins(event.target.value);
          }}
        />
      </div>

      <p className="panel__note">
        Only these websites can open a chat. This is what stops somebody copying your one line of
        code onto their own site and running up your assistant&rsquo;s bill. Separate several with a
        space or a comma, and include <code>https://</code>.
      </p>

      <button type="submit" className="act act--strong" disabled={busy || !ready}>
        Create the chat box
      </button>
    </form>
  );
}

function stateClass(status: string): string {
  if (status === 'connected') return 'state state--approved';
  if (NEEDS_ATTENTION.has(status)) return 'state state--waiting';
  return 'state';
}
