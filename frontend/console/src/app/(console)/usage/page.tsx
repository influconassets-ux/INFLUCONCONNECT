'use client';

import { useCallback, useEffect, useState } from 'react';

import { api, ApiError, type UsageRow } from '@influcon/web/api';

/**
 * What each customer used, over a window (requirement IN-04).
 *
 * This is the screen an invoice would be built from, if there were
 * invoices — and there are not, so it is careful to show usage and not
 * money. Putting a rupee figure here before a plan table exists would be
 * inventing a price, and somebody would read it out to a client.
 *
 * `Model calls` is the column that matters commercially: it counts replies
 * that actually went to a model and excludes the extractive fallback, which
 * quotes approved text and costs nothing.
 */

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export default function UsagePage() {
  const [rows, setRows] = useState<readonly UsageRow[]>([]);
  const [month, setMonth] = useState(() => currentMonth());
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);

  const reload = useCallback(async (value: string) => {
    setLoading(true);
    try {
      const { from, to } = monthWindow(value);
      const result = await api<{ rows: UsageRow[] }>(`/console/usage?from=${from}&to=${to}`);
      setRows(result.rows);
      setProblem(null);
    } catch (error) {
      setProblem(error instanceof ApiError ? error.message : 'Lost contact with the service.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload(month);
  }, [reload, month]);

  const used = rows.filter((row) => row.inbound > 0 || row.aiReplies > 0);
  const idle = rows.filter((row) => row.inbound === 0 && row.aiReplies === 0);

  const totals = used.reduce(
    (sum, row) => ({
      inbound: sum.inbound + row.inbound,
      aiReplies: sum.aiReplies + row.aiReplies,
      modelCalls: sum.modelCalls + row.modelCalls,
    }),
    { inbound: 0, aiReplies: 0, modelCalls: 0 },
  );

  return (
    <>
      <section className="panel">
        <h2 className="panel__title">Usage</h2>
        <p className="panel__note">
          What each business put through Connect. There are no plans or prices in the product yet,
          so these are counts and not charges.
        </p>

        <div className="setting__row" style={{ marginBottom: 'var(--gap-3)' }}>
          <label htmlFor="usage-month" className="setting__why" style={{ marginBottom: 0 }}>
            Month
          </label>
          <select
            id="usage-month"
            value={month}
            onChange={(event) => {
              setMonth(event.target.value);
            }}
          >
            {recentMonths().map((value) => (
              <option key={value} value={value}>
                {monthLabel(value)}
              </option>
            ))}
          </select>
        </div>

        {loading ? (
          <p className="panel__note">Reading…</p>
        ) : (
          <>
            <div className="gauges">
              <Figure label="Messages received" value={totals.inbound} />
              <Figure label="Assistant replies" value={totals.aiReplies} />
              <Figure label="Model calls" value={totals.modelCalls} />
              <Figure label="Businesses active" value={used.length} />
            </div>

            {used.length === 0 ? (
              <p className="panel__note">Nothing was sent or received in this month.</p>
            ) : (
              <div className="rows">
                {used.map((row) => (
                  <UsageLine key={row.workspaceId} row={row} />
                ))}
              </div>
            )}
          </>
        )}
      </section>

      {!loading && idle.length > 0 ? (
        <section className="panel">
          <h2 className="panel__title">Used nothing this month</h2>
          <p className="panel__note">
            Paying for a month they did not use, or never got started. Either way these are the
            accounts worth a phone call.
          </p>
          <div className="rows">
            {idle.map((row) => (
              <div key={row.workspaceId} className="row">
                <div className="row__main">
                  <span className="row__name">{row.name}</span>
                  <span className="row__meta">
                    {row.activeChannels === 0
                      ? 'No channel connected yet'
                      : `${row.activeChannels} channel${row.activeChannels === 1 ? '' : 's'} connected, nothing sent`}
                    {row.status === 'suspended' ? ' · suspended' : null}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {problem ? (
        <p className="problem" role="alert">
          {problem}
        </p>
      ) : null}
    </>
  );
}

function UsageLine({ row }: { row: UsageRow }) {
  return (
    <div className="row">
      <div className="row__main">
        <span className="row__name">{row.name}</span>
        <span className="row__meta">
          {row.inbound.toLocaleString('en-IN')} in · {row.aiReplies.toLocaleString('en-IN')} by the
          assistant · {row.staffReplies.toLocaleString('en-IN')} by a person ·{' '}
          {row.conversations.toLocaleString('en-IN')} conversations
        </span>
        <span className="row__meta">
          {row.modelCalls.toLocaleString('en-IN')} model calls
          {row.aiReplies > row.modelCalls
            ? ` · ${(row.aiReplies - row.modelCalls).toLocaleString('en-IN')} answered from approved content, at no model cost`
            : null}
        </span>
      </div>
    </div>
  );
}

function Figure({ label, value }: { label: string; value: number }) {
  return (
    <div className="gauge">
      <span className="gauge__figure">{value.toLocaleString('en-IN')}</span>
      <span className="gauge__label">{label}</span>
    </div>
  );
}

function currentMonth(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** This month and the eleven before it. */
function recentMonths(): string[] {
  const now = new Date();
  const months: string[] = [];

  for (let back = 0; back < 12; back += 1) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    months.push(`${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`);
  }

  return months;
}

function monthLabel(value: string): string {
  const [year, month] = value.split('-');
  return `${MONTHS[Number(month) - 1] ?? value} ${year}`;
}

/**
 * The first and last day of a month, as the API's date-only window.
 *
 * `to` is the last day of the month, which the API treats as inclusive by
 * adding a day internally — so December returns the whole of the 31st.
 */
function monthWindow(value: string): { from: string; to: string } {
  const [year, month] = value.split('-').map(Number);
  const last = new Date(Date.UTC(year ?? 1970, month ?? 1, 0)).getUTCDate();

  return {
    from: `${value}-01`,
    to: `${value}-${String(last).padStart(2, '0')}`,
  };
}
