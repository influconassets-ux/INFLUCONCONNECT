'use client';

import { useState } from 'react';

import type { ProvisionedWorkspace, WorkspaceSummary } from '@influcon/web/api';
import { shortSince } from '@influcon/web/time';

/**
 * InfluCon's register of customers (requirement IN-04).
 *
 * The same ruled book as every other screen, which is deliberate: this is
 * not a separate product with a separate language, it is one more register,
 * and an operator who knows the inbox can read it on sight.
 *
 * What it will not show is as much the point as what it will. There are no
 * conversations here, no customer names, no channel credentials — counts
 * only. An InfluCon operator can see that a salon took 412 conversations
 * last month and cannot read one of them without that owner's live support
 * grant. Nothing on this screen is a way around that.
 */

const STATE_WORDS: Record<string, string> = {
  active: 'Active',
  provisioning: 'Being set up',
  suspended: 'Suspended',
  closed: 'Closed',
};

export function Customers({
  workspaces,
  busy,
  handover,
  onProvision,
  onResetOwner,
  onSetStatus,
  onDismissHandover,
}: {
  workspaces: readonly WorkspaceSummary[];
  busy: boolean;
  handover: ProvisionedWorkspace | null;
  onProvision: (input: { name: string; ownerEmail: string; ownerName: string }) => Promise<unknown>;
  onResetOwner: (workspaceId: string, ownerEmail: string) => Promise<unknown>;
  onSetStatus: (workspaceId: string, status: 'active' | 'suspended' | 'closed') => Promise<unknown>;
  onDismissHandover: () => void;
}) {
  return (
    <>
      {handover ? <Handover handover={handover} onDismiss={onDismissHandover} /> : null}

      <section className="panel">
        <h2 className="panel__title">Onboard a business</h2>
        <p className="panel__note">
          Creates the business and the owner&rsquo;s login together. You will be shown the first
          password once, on the next screen — pass it on, then it is gone.
        </p>
        <NewWorkspace busy={busy} onProvision={onProvision} />
      </section>

      <section className="panel">
        <h2 className="panel__title">Businesses on the platform</h2>
        <p className="panel__note">
          How much each one is using InfluCon Connect. Reading a conversation needs that
          owner&rsquo;s support grant and happens in their inbox, not here.
        </p>

        {workspaces.length === 0 ? (
          <p className="panel__note">No businesses yet.</p>
        ) : (
          <div className="rows">
            {workspaces.map((workspace) => (
              <WorkspaceRow
                key={workspace.id}
                workspace={workspace}
                busy={busy}
                onResetOwner={onResetOwner}
                onSetStatus={onSetStatus}
              />
            ))}
          </div>
        )}
      </section>
    </>
  );
}

/**
 * The password, shown once.
 *
 * Given the whole top of the screen rather than a toast, because it cannot
 * be recovered and a toast that times out while somebody reaches for a pen
 * costs a support call. It stays until dismissed.
 */
function Handover({
  handover,
  onDismiss,
}: {
  handover: ProvisionedWorkspace;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const block = `InfluCon Connect\nSign in: ${handover.ownerEmail}\nPassword: ${handover.temporaryPassword}`;

  return (
    <section className="handover" role="status">
      <h2 className="handover__title">Hand these to {handover.ownerEmail}</h2>
      <p className="handover__why">
        This password is not stored anywhere readable and will not be shown again. If it is lost,
        issue a new one from the register below.
      </p>

      <dl className="handover__pair">
        <dt>Sign in</dt>
        <dd>{handover.ownerEmail}</dd>
        <dt>Password</dt>
        <dd className="handover__secret">{handover.temporaryPassword}</dd>
      </dl>

      <div className="row__acts">
        <button
          type="button"
          className="act"
          onClick={() => {
            void navigator.clipboard.writeText(block).then(() => {
              setCopied(true);
            });
          }}
        >
          {copied ? 'Copied' : 'Copy both'}
        </button>
        <button type="button" className="act act--strong" onClick={onDismiss}>
          I have passed these on
        </button>
      </div>
    </section>
  );
}

function WorkspaceRow({
  workspace,
  busy,
  onResetOwner,
  onSetStatus,
}: {
  workspace: WorkspaceSummary;
  busy: boolean;
  onResetOwner: (workspaceId: string, ownerEmail: string) => Promise<unknown>;
  onSetStatus: (workspaceId: string, status: 'active' | 'suspended' | 'closed') => Promise<unknown>;
}) {
  const quiet = workspace.conversationCount === 0;
  const suspended = workspace.status === 'suspended';

  return (
    <div className={`row${suspended ? ' row--attention' : ''}`}>
      <div className="row__main">
        <span className="row__name">{workspace.name}</span>
        <span className="row__meta">
          {workspace.ownerName ? `${workspace.ownerName} · ` : null}
          {workspace.ownerEmail ?? 'no owner'}
          {' · '}
          <span className="state">{STATE_WORDS[workspace.status] ?? workspace.status}</span>
        </span>
        {suspended ? (
          <span className="row__fault">
            Suspended. Nobody at this business can sign in, and the assistant is not answering their
            customers. Nothing has been deleted.
          </span>
        ) : null}
        <span className="row__meta">
          {count(workspace.userCount, 'person', 'people')}
          {' · '}
          {count(workspace.channelCount, 'channel', 'channels')}
          {' · '}
          {count(workspace.conversationCount, 'conversation', 'conversations')}
          {workspace.lastMessageAt
            ? ` · last message ${shortSince(workspace.lastMessageAt)} ago`
            : null}
          {quiet ? ' · not started yet' : null}
        </span>
      </div>

      <div className="row__acts">
        <button
          type="button"
          className="act act--quiet"
          disabled={busy}
          onClick={() => {
            const next = suspended ? 'active' : 'suspended';
            const warning = suspended
              ? `Let ${workspace.name} back in? Their people can sign in again straight away.`
              : `Suspend ${workspace.name}? Nobody there will be able to sign in, and the assistant stops answering their customers. Nothing is deleted and you can undo this.`;
            if (window.confirm(warning)) {
              void onSetStatus(workspace.id, next);
            }
          }}
        >
          {suspended ? 'Let back in' : 'Suspend'}
        </button>
        {workspace.ownerEmail ? (
          <button
            type="button"
            className="act act--quiet"
            disabled={busy}
            onClick={() => {
              if (
                window.confirm(
                  `Issue a new password for ${workspace.ownerEmail}? Their current password stops working immediately and they will be signed out everywhere.`,
                )
              ) {
                void onResetOwner(workspace.id, workspace.ownerEmail ?? '');
              }
            }}
          >
            New password
          </button>
        ) : null}
      </div>
    </div>
  );
}

function NewWorkspace({
  busy,
  onProvision,
}: {
  busy: boolean;
  onProvision: (input: { name: string; ownerEmail: string; ownerName: string }) => Promise<unknown>;
}) {
  const [name, setName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');

  const ready =
    name.trim().length >= 2 &&
    ownerName.trim().length >= 2 &&
    /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(ownerEmail.trim());

  return (
    <form
      className="adder"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        void onProvision({
          name: name.trim(),
          ownerName: ownerName.trim(),
          ownerEmail: ownerEmail.trim(),
        }).then(() => {
          setName('');
          setOwnerName('');
          setOwnerEmail('');
        });
      }}
    >
      <div className="field">
        <label htmlFor="ws-name">Business name</label>
        <input
          id="ws-name"
          type="text"
          placeholder="Sharma Salon"
          value={name}
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
      </div>

      <div className="field">
        <label htmlFor="ws-owner">Owner&rsquo;s name</label>
        <input
          id="ws-owner"
          type="text"
          placeholder="Priya Sharma"
          value={ownerName}
          onChange={(event) => {
            setOwnerName(event.target.value);
          }}
        />
      </div>

      <div className="field">
        <label htmlFor="ws-email">Owner&rsquo;s email — this is their sign-in</label>
        <input
          id="ws-email"
          type="email"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="priya@sharmasalon.in"
          value={ownerEmail}
          onChange={(event) => {
            setOwnerEmail(event.target.value);
          }}
        />
      </div>

      <button type="submit" className="act act--strong" disabled={busy || !ready}>
        Create the business
      </button>
    </form>
  );
}

function count(value: number, one: string, many: string): string {
  return `${value} ${value === 1 ? one : many}`;
}
