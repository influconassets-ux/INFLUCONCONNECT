'use client';

import { useCallback, useEffect, useState } from 'react';

import { api, ApiError, type PlatformHealth } from '@influcon/web/api';

/**
 * Is anything wrong right now (permission `platform:health`).
 *
 * The one screen somebody looks at when a customer phones to say nothing is
 * working, so it answers that question first and explains itself second.
 * Every figure that should be zero is set in the signal ink when it is not,
 * and in the ordinary ink when it is — so a healthy platform is a page with
 * no red on it, readable from across a room.
 *
 * It refreshes on its own every fifteen seconds, which is the one place in
 * this product where polling is the right answer: nobody watching a health
 * screen wants to press a button to find out whether the thing they are
 * waiting for has cleared.
 */
export default function HealthPage() {
  const [health, setHealth] = useState<PlatformHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setHealth(await api<PlatformHealth>('/console/health'));
      setProblem(null);
    } catch (error) {
      setProblem(error instanceof ApiError ? error.message : 'Lost contact with the service.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
    const timer = setInterval(() => {
      void reload();
    }, 15_000);
    return () => {
      clearInterval(timer);
    };
  }, [reload]);

  if (loading || !health) {
    return <p className="panel__note">Reading…</p>;
  }

  const faults =
    health.channelsInError +
    health.failedSends24h +
    health.webhooksFailed24h +
    (health.queues?.reduce((total, queue) => total + queue.failed, 0) ?? 0);

  return (
    <>
      <section className="panel">
        <h2 className="panel__title">
          {faults === 0 ? 'Nothing is broken' : 'Something needs attention'}
        </h2>
        <p className="panel__note">
          Across every business on the platform, refreshed every fifteen seconds. Figures counted
          over the last 24 hours where it says so.
        </p>

        <div className="gauges">
          <Gauge label="Channels not working" value={health.channelsInError} bad={(n) => n > 0} />
          <Gauge label="Sends that failed" value={health.failedSends24h} bad={(n) => n > 0} />
          <Gauge label="Webhooks that failed" value={health.webhooksFailed24h} bad={(n) => n > 0} />
          <Gauge
            label="Longest a customer has waited"
            value={health.oldestWaitMinutes}
            unit="min"
            bad={(n) => n > 30}
          />
        </div>
      </section>

      <section className="panel">
        <h2 className="panel__title">Traffic</h2>
        <div className="gauges">
          <Gauge label="Messages, 24h" value={health.messages24h} bad={() => false} />
          <Gauge label="Assistant replies, 24h" value={health.replies24h} bad={() => false} />
          <Gauge
            label="Customers waiting now"
            value={health.conversationsWaiting}
            bad={(n) => n > 20}
          />
          <Gauge label="Channels connected" value={health.channelsTotal} bad={() => false} />
        </div>
      </section>

      <section className="panel">
        <h2 className="panel__title">Work waiting to be done</h2>
        <p className="panel__note">
          Each queue the workers draw from. Anything stuck in <strong>failed</strong> has already
          exhausted its retries and will not move on its own.
        </p>

        {health.queues === null ? (
          /* Deliberately not zeroes: a confident zero during a Redis outage
             is the most misleading number a health screen can show. */
          <p className="row__fault">
            The queue server could not be reached, so none of these figures are known. Everything
            above comes from the database and is still accurate.
          </p>
        ) : (
          <div className="rows">
            {health.queues.map((queue) => (
              <div key={queue.name} className={`row${queue.failed > 0 ? ' row--attention' : ''}`}>
                <div className="row__main">
                  <span className="row__name">{queue.name}</span>
                  <span className="row__meta">
                    {queue.waiting} waiting · {queue.active} running · {queue.delayed} scheduled
                    {queue.failed > 0 ? null : ' · none failed'}
                  </span>
                  {queue.failed > 0 ? (
                    <span className="row__fault">
                      {queue.failed} gave up after retrying. These need looking at by hand.
                    </span>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="panel">
        <h2 className="panel__title">Accounts</h2>
        <div className="gauges">
          <Gauge label="Active" value={health.workspacesActive} bad={() => false} />
          <Gauge label="Suspended" value={health.workspacesSuspended} bad={() => false} />
        </div>
      </section>

      {problem ? (
        <p className="problem" role="alert">
          {problem}
        </p>
      ) : null}
    </>
  );
}

/**
 * One figure.
 *
 * `bad` decides the ink rather than a fixed threshold in CSS, because the
 * line between fine and not differs per figure: one failed channel matters,
 * four hundred messages does not.
 */
function Gauge({
  label,
  value,
  unit,
  bad,
}: {
  label: string;
  value: number;
  unit?: string;
  bad: (value: number) => boolean;
}) {
  return (
    <div className="gauge">
      <span className={`gauge__figure${bad(value) ? ' gauge__figure--bad' : ''}`}>
        {value.toLocaleString('en-IN')}
        {unit ? <span className="gauge__unit"> {unit}</span> : null}
      </span>
      <span className="gauge__label">{label}</span>
    </div>
  );
}
