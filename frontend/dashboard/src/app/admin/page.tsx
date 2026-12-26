'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';

import {
  api,
  ApiError,
  type Me,
  type ProvisionedWorkspace,
  type WorkspaceSummary,
} from '../../lib/api';
import { Workspaces } from '../../components/Workspaces';

/**
 * InfluCon's screen (work package 1.1, requirement IN-04).
 *
 * The only screen in the product that is not a customer's. Its masthead is
 * deliberately different — no Inbox, no Leads — because an InfluCon operator
 * signed in here has no inbox of their own, and offering links to one would
 * suggest a door that is correctly locked.
 *
 * `workspace:provision` is held by `influcon_admin` and by no other role,
 * not even under a support grant. An owner who finds this URL is told what
 * it is and why it is not theirs.
 */
export default function AdminPage() {
  const router = useRouter();

  const [me, setMe] = useState<Me | null>(null);
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceSummary[]>([]);
  const [handover, setHandover] = useState<ProvisionedWorkspace | null>(null);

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

  const reload = useCallback(async () => {
    try {
      const result = await api<{ workspaces: WorkspaceSummary[] }>('/admin/workspaces');
      setWorkspaces(result.workspaces);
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

  async function signOut() {
    try {
      await api('/auth/sign-out', { method: 'POST' });
    } finally {
      router.replace('/sign-in');
    }
  }

  /**
   * Provision, and hold the response.
   *
   * Unlike every other action on the platform this one returns something
   * that cannot be fetched again, so the result is put into state before
   * the list is reloaded. If the reload failed and this were not held
   * first, the password would be lost to a network blip.
   */
  async function provision(input: { name: string; ownerEmail: string; ownerName: string }) {
    setBusy(true);
    try {
      const created = await api<ProvisionedWorkspace>('/admin/workspaces', {
        method: 'POST',
        body: input,
      });
      setHandover(created);
      setProblem(null);
      await reload();
    } catch (error) {
      handle(error);
    } finally {
      setBusy(false);
    }
  }

  async function resetOwner(workspaceId: string, ownerEmail: string) {
    setBusy(true);
    try {
      const result = await api<{ temporaryPassword: string }>('/admin/workspaces/reset-owner', {
        method: 'POST',
        body: { workspaceId, ownerEmail },
      });
      setHandover({
        workspaceId,
        slug: workspaces.find((workspace) => workspace.id === workspaceId)?.slug ?? '',
        ownerEmail,
        temporaryPassword: result.temporaryPassword,
      });
      setProblem(null);
    } catch (error) {
      handle(error);
    } finally {
      setBusy(false);
    }
  }

  const canProvision = me?.permissions.includes('workspace:provision') ?? false;

  return (
    <div className="shell">
      <header className="masthead">
        <p className="masthead__name">InfluCon Connect</p>
        <span className="masthead__where" aria-current="page">
          Operations
        </span>
        <span className="masthead__spacer" />
        {me ? <span className="masthead__who">{me.name}</span> : null}
        <button type="button" className="linkish masthead__who" onClick={() => void signOut()}>
          Sign out
        </button>
      </header>

      <div className="workbench">
        <div className="workbench__inner">
          {loading || !me ? (
            <p className="panel__note">Reading…</p>
          ) : !canProvision ? (
            <section className="panel">
              <h2 className="panel__title">This screen belongs to InfluCon</h2>
              <p className="panel__note">
                It is where InfluCon sets up a new business and its first login. It is not part of
                your business&rsquo;s account, and nothing on it would show you anything about your
                own customers.
              </p>
              <button
                type="button"
                className="act act--strong"
                onClick={() => {
                  router.push('/inbox');
                }}
              >
                Back to the inbox
              </button>
            </section>
          ) : (
            <Workspaces
              workspaces={workspaces}
              busy={busy}
              handover={handover}
              onProvision={provision}
              onResetOwner={resetOwner}
              onDismissHandover={() => {
                setHandover(null);
              }}
            />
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
