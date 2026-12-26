'use client';

import { useCallback, useEffect, useState } from 'react';

import { api, ApiError, type ProvisionedWorkspace, type WorkspaceSummary } from '../../../lib/api';
import { Customers } from '../../../components/console/Customers';

/**
 * The customer register (requirement IN-04).
 *
 * Onboarding and account administration: create a business and its owner
 * login, suspend one that has stopped paying, let it back in, and issue a
 * new password for an owner who is locked out.
 *
 * The shell, the navigation and the role check live in the console layout,
 * so this file is only the screen.
 */
export default function CustomersPage() {
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceSummary[]>([]);
  const [handover, setHandover] = useState<ProvisionedWorkspace | null>(null);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const handle = useCallback((error: unknown) => {
    setProblem(error instanceof ApiError ? error.message : 'Lost contact with the service.');
  }, []);

  const reload = useCallback(async () => {
    try {
      const result = await api<{ workspaces: WorkspaceSummary[] }>('/console/customers');
      setWorkspaces(result.workspaces);
      setProblem(null);
    } catch (error) {
      handle(error);
    } finally {
      setLoading(false);
    }
  }, [handle]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /**
   * Provision, and hold the response before anything else can fail.
   *
   * Unlike every other action in the product this one returns something
   * that cannot be fetched again. If the register reload failed and the
   * password were not already in state, a network blip would lose it.
   */
  async function provision(input: { name: string; ownerEmail: string; ownerName: string }) {
    setBusy(true);
    try {
      const created = await api<ProvisionedWorkspace>('/console/customers', {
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
      const result = await api<{ temporaryPassword: string }>('/console/customers/reset-owner', {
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

  async function setStatus(workspaceId: string, status: 'active' | 'suspended' | 'closed') {
    setBusy(true);
    try {
      await api(`/console/customers/${workspaceId}/status`, { method: 'POST', body: { status } });
      await reload();
      setProblem(null);
    } catch (error) {
      handle(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {loading ? (
        <p className="panel__note">Reading…</p>
      ) : (
        <Customers
          workspaces={workspaces}
          busy={busy}
          handover={handover}
          onProvision={provision}
          onResetOwner={resetOwner}
          onSetStatus={setStatus}
          onDismissHandover={() => {
            setHandover(null);
          }}
        />
      )}

      {problem ? (
        <p className="problem" role="alert">
          {problem}
        </p>
      ) : null}
    </>
  );
}
