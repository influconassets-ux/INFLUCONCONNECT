'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import { api, ApiError, type Me } from '@influcon/web/api';

/**
 * The console's shell.
 *
 * InfluCon's product, served from its own origin: there is no inbox here,
 * no assistant and no pipeline, because an operator has none of those. A
 * link to one would advertise a door that is correctly locked.
 *
 * The guard lives in this shell rather than in each screen, so a screen
 * added later cannot forget it. The real enforcement is on the API, which
 * refuses every console route to any role but influcon_admin; this only
 * decides what is worth drawing. An owner who somehow reaches this app is
 * told what it is and sent back, rather than shown an empty page.
 */

const SECTIONS = [
  { href: '/customers', label: 'Customers' },
  { href: '/support', label: 'Support access' },
  { href: '/health', label: 'Health' },
  { href: '/usage', label: 'Usage' },
] as const;

/**
 * Where the customer's dashboard lives, if we have been told.
 *
 * A different origin, so a plain link rather than a route push.
 *
 * Undefined rather than a localhost fallback when the variable is missing.
 * The fallback used to be `http://localhost:3000`, which is right on a
 * laptop and actively misleading anywhere else: a deployed console told a
 * real person their dashboard was on their own machine. A sentence with no
 * link is worse than a sentence with a working one and far better than a
 * sentence with a wrong one.
 */
function dashboardUrl(): string | undefined {
  const url = process.env.NEXT_PUBLIC_DASHBOARD_URL?.trim();
  return url && url.length > 0 ? url : undefined;
}

export default function ConsoleShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();

  const [me, setMe] = useState<Me | null>(null);
  const [checked, setChecked] = useState(false);
  const [unreachable, setUnreachable] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;

    void (async () => {
      try {
        const who = await api<Me>('/auth/me');
        if (alive) {
          setMe(who);
          setUnreachable(null);
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          router.replace('/sign-in');
          return;
        }

        // Anything else — the API is down, the proxy has no upstream, the
        // network dropped. This used to fall through to the "not an
        // operator" screen below, which is a confident answer to a question
        // we never got to ask, and it sent people looking for the wrong
        // problem. A failed call is not a verdict about who you are.
        if (alive) {
          setUnreachable(
            error instanceof ApiError
              ? `The API answered ${error.status}.`
              : 'No reply from the API.',
          );
        }
      } finally {
        if (alive) setChecked(true);
      }
    })();

    return () => {
      alive = false;
    };
  }, [router]);

  async function signOut() {
    try {
      await api('/auth/sign-out', { method: 'POST' });
    } finally {
      router.replace('/sign-in');
    }
  }

  const isOperator = me?.permissions.includes('workspace:provision') ?? false;

  if (!checked) {
    return (
      <div className="shell">
        <div className="workbench">
          <div className="workbench__inner">
            <p className="panel__note">Reading…</p>
          </div>
        </div>
      </div>
    );
  }

  if (unreachable) {
    return (
      <div className="shell">
        <div className="workbench">
          <div className="workbench__inner">
            <section className="panel">
              <h2 className="panel__title">The console cannot reach the API</h2>
              <p className="panel__note">
                {unreachable} This is not about your account — nothing has been checked yet.
              </p>
              <p className="panel__note">
                If this console was deployed in the last few minutes, the usual cause is{' '}
                <code>API_ORIGIN</code> being unset or wrong on the host, so the proxy at{' '}
                <code>/api</code> has nowhere to forward to.
              </p>
              <button
                type="button"
                className="act"
                onClick={() => {
                  window.location.reload();
                }}
              >
                Try again
              </button>
            </section>
          </div>
        </div>
      </div>
    );
  }

  if (!isOperator) {
    return (
      <div className="shell">
        <div className="workbench">
          <div className="workbench__inner">
            <section className="panel">
              <h2 className="panel__title">This is InfluCon&rsquo;s console</h2>
              <p className="panel__note">
                It is where InfluCon sets up and looks after the businesses using Connect. It is not
                part of your account, and nothing in it would show you anything about your own
                customers.
              </p>
              {dashboardUrl() ? (
                <p className="panel__note">
                  Your own dashboard is at{' '}
                  <a className="linkish" href={dashboardUrl()}>
                    {dashboardUrl()}
                  </a>
                  .
                </p>
              ) : (
                <p className="panel__note">
                  Your own dashboard is at a different address. Whoever set this up can tell you
                  which.
                </p>
              )}
            </section>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="shell">
      <header className="masthead masthead--console">
        <p className="masthead__name">
          InfluCon <span className="masthead__role">Console</span>
        </p>
        {SECTIONS.map((section) =>
          pathname === section.href ? (
            <span key={section.href} className="masthead__where" aria-current="page">
              {section.label}
            </span>
          ) : (
            <button
              key={section.href}
              type="button"
              className="linkish masthead__where"
              onClick={() => {
                router.push(section.href);
              }}
            >
              {section.label}
            </button>
          ),
        )}
        <span className="masthead__spacer" />
        {me ? <span className="masthead__who">{me.name}</span> : null}
        <button type="button" className="linkish masthead__who" onClick={() => void signOut()}>
          Sign out
        </button>
      </header>

      <div className="workbench">
        <div className="workbench__inner">{children}</div>
      </div>
    </div>
  );
}
