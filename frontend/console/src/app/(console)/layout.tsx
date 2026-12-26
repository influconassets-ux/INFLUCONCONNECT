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
 * Where the customer's dashboard lives.
 *
 * A different origin, so this is a plain link and not a route push. The
 * fallback is the local dev port; in any real deployment the variable is
 * set, because the two apps are on two domains.
 */
function dashboardUrl(): string {
  return process.env.NEXT_PUBLIC_DASHBOARD_URL ?? 'http://localhost:3000';
}

export default function ConsoleShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();

  const [me, setMe] = useState<Me | null>(null);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    let alive = true;

    void (async () => {
      try {
        const who = await api<Me>('/auth/me');
        if (alive) setMe(who);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          router.replace('/sign-in');
          return;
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
              <p className="panel__note">
                Your own dashboard is at{' '}
                <a className="linkish" href={dashboardUrl()}>
                  {dashboardUrl()}
                </a>
                .
              </p>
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
