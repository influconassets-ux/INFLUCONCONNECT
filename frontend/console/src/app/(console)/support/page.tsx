'use client';

import { useCallback, useEffect, useState } from 'react';

import { api, ApiError, type SupportGrant } from '@influcon/web/api';
import { shortSince } from '@influcon/web/time';

/**
 * Who can see inside whose account.
 *
 * The screen that has to be honest or the product's whole promise is
 * theatre. There is no button here that grants access, and that absence is
 * the feature: a grant's granter is an owner of the business it covers, so
 * InfluCon asks out of band, the owner opens the door, and it shuts by
 * itself at a time the owner chose. An operator can only hand access back
 * early, which is the one direction that needs no permission.
 *
 * Live grants are listed first and carry the red margin rule — not because
 * they are wrong, but because an open door into somebody else's customer
 * records is the thing on this page that should never go unnoticed.
 */
export default function SupportPage() {
  const [grants, setGrants] = useState<readonly SupportGrant[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const result = await api<{ grants: SupportGrant[] }>('/console/support-grants');
      setGrants(result.grants);
      setProblem(null);
    } catch (error) {
      setProblem(error instanceof ApiError ? error.message : 'Lost contact with the service.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function revoke(id: string) {
    setBusy(true);
    try {
      await api(`/console/support-grants/${id}/revoke`, { method: 'POST' });
      await reload();
    } catch (error) {
      setProblem(error instanceof ApiError ? error.message : 'Lost contact with the service.');
    } finally {
      setBusy(false);
    }
  }

  const live = grants.filter((grant) => grant.live);
  const past = grants.filter((grant) => !grant.live);

  return (
    <>
      <section className="panel">
        <h2 className="panel__title">
          {live.length === 0
            ? 'No account is open to InfluCon'
            : `${live.length} account${live.length === 1 ? ' is' : 's are'} open to InfluCon`}
        </h2>
        <p className="panel__note">
          InfluCon cannot give itself access to a business&rsquo;s conversations. An owner grants
          it, with a reason and an expiry they choose, and it closes by itself. There is no button
          on this screen that opens an account — only one that closes it early.
        </p>

        {live.length === 0 ? (
          <p className="panel__note">
            Nobody at InfluCon can currently read any customer&rsquo;s messages. Ask an owner to
            grant access from their own account if you need to look at something with them.
          </p>
        ) : (
          <div className="rows">
            {live.map((grant) => (
              <GrantRow key={grant.id} grant={grant} busy={busy} onRevoke={revoke} />
            ))}
          </div>
        )}
      </section>

      <section className="panel">
        <h2 className="panel__title">Everything that came before</h2>
        <p className="panel__note">
          Expired and handed-back access, newest first. Kept so that &ldquo;who looked at our
          account, and why&rdquo; always has an answer.
        </p>

        {loading ? (
          <p className="panel__note">Reading…</p>
        ) : past.length === 0 ? (
          <p className="panel__note">No account has ever been opened to InfluCon.</p>
        ) : (
          <div className="rows">
            {past.map((grant) => (
              <GrantRow key={grant.id} grant={grant} busy={busy} onRevoke={revoke} />
            ))}
          </div>
        )}
      </section>

      {problem ? (
        <p className="problem" role="alert">
          {problem}
        </p>
      ) : null}
    </>
  );
}

function GrantRow({
  grant,
  busy,
  onRevoke,
}: {
  grant: SupportGrant;
  busy: boolean;
  onRevoke: (id: string) => Promise<unknown>;
}) {
  return (
    <div className={`row${grant.live ? ' row--attention' : ''}`}>
      <div className="row__main">
        <span className="row__name">{grant.workspaceName}</span>
        <span className="row__meta">
          {grant.grantedToName} · granted by {grant.grantedByName} {shortSince(grant.createdAt)} ago
        </span>

        {/* The owner's own words. Shown, not summarised: the reason is the
            record, and paraphrasing it would defeat the point of asking. */}
        <span className="grant__reason">&ldquo;{grant.reason}&rdquo;</span>

        <span className="row__meta">{closingWords(grant)}</span>
      </div>

      <div className="row__acts">
        {grant.live ? (
          <button
            type="button"
            className="act"
            disabled={busy}
            onClick={() => {
              if (
                window.confirm(
                  `Hand back access to ${grant.workspaceName} now? You will not be able to see their conversations again until the owner grants it afresh.`,
                )
              ) {
                void onRevoke(grant.id);
              }
            }}
          >
            Hand it back now
          </button>
        ) : null}
      </div>
    </div>
  );
}

function closingWords(grant: SupportGrant): string {
  if (grant.revokedAt) {
    return `Handed back ${shortSince(grant.revokedAt)} ago`;
  }

  const expires = new Date(grant.expiresAt).getTime();

  if (Number.isNaN(expires)) return 'Expiry unknown';

  if (expires <= Date.now()) {
    return `Expired ${shortSince(grant.expiresAt)} ago`;
  }

  const minutes = Math.round((expires - Date.now()) / 60_000);

  if (minutes < 60) return `Closes by itself in ${minutes} min`;

  const hours = Math.round(minutes / 60);
  return `Closes by itself in ${hours} hour${hours === 1 ? '' : 's'}`;
}
