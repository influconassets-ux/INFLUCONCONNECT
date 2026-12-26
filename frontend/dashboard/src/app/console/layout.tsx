'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import { api, ApiError, type Me } from '../../lib/api';

/**
 * The console's own shell.
 *
 * This is InfluCon's product, not a customer's, and it is laid out as a
 * separate one: its own masthead, its own navigation, and no link to an
 * inbox, an assistant or a pipeline. An operator signed in here has no
 * inbox of their own, and offering the link would advertise a door that is
 * correctly locked.
 *
 * The guard lives in the layout rather than in each page so that a new
 * screen added under /console cannot forget it. The real enforcement is on
 * the API, which refuses every one of these routes to any role but
 * influcon_admin — this only decides what is worth drawing.
 */

const SECTIONS = [
  { href: '/console/customers', label: 'Customers' },
  { href: '/console/support', label: 'Support access' },
  { href: '/console/health', label: 'Health' },
  { href: '/console/usage', label: 'Usage' },
] as const;

export default function ConsoleLayout({ children }: { children: React.ReactNode }) {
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
