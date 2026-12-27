'use client';

import type { LeadStage } from '@influcon/shared/lead';

import type { Lead, LeadColumn } from '@influcon/web/api';
import { shortSince, stageName } from '@influcon/web/time';

/**
 * The pipeline, as the enquiry book it replaces.
 *
 * The inbox is a register: ruled lines, a margin rule for what needs
 * attention, blue for the assistant. A pipeline is the same book turned
 * sideways — five columns instead of one, and a line moves across it as the
 * work progresses. So this is not a board of cards. It is the same ruled
 * line, in five columns.
 *
 * The margin rule keeps its meaning. In the inbox it says how long someone
 * has waited; here it says how hot the lead is, which is the same question
 * — who should I deal with first. Hot takes the full signal rule, warm a
 * quiet one, cold none at all. An owner who has used the inbox for a week
 * already knows how to read this column without being told.
 *
 * Blue keeps its meaning too: it marks what the assistant did, so a lead
 * the assistant captured on its own carries the blue pen, and one somebody
 * added by hand does not.
 */

interface Props {
  readonly columns: readonly LeadColumn[];
  readonly selectedId: string | null;
  readonly loading: boolean;
  readonly onSelect: (id: string) => void;
}

export function Pipeline({ columns, selectedId, loading, onSelect }: Props) {
  const empty = columns.every((column) => column.total === 0);

  if (loading) {
    return (
      <div className="spread" aria-busy="true">
        <p className="spread__note">Reading the pipeline…</p>
      </div>
    );
  }

  if (empty) {
    return (
      <div className="spread">
        <div className="spread__note">
          <p style={{ fontSize: 'var(--step-1)', color: 'var(--ink)', margin: '0 0 0.5rem' }}>
            No leads yet.
          </p>
          <p style={{ margin: 0 }}>
            The assistant opens a lead when someone asks to book, asks a price, or gives a date.
            Answer a few enquiries in the inbox and they will appear here.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="spread">
      {columns.map((column) => (
        <Column key={column.stage} column={column} selectedId={selectedId} onSelect={onSelect} />
      ))}
    </div>
  );
}

function Column({
  column,
  selectedId,
  onSelect,
}: {
  readonly column: LeadColumn;
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
}) {
  const hidden = column.total - column.leads.length;

  return (
    <section className="ledger" aria-label={stageName(column.stage)}>
      <h2 className="ledger__head">
        {stageName(column.stage)}
        <span className="ledger__count">{column.total}</span>
      </h2>

      {column.leads.length === 0 ? (
        <p className="ledger__empty">Nothing here.</p>
      ) : (
        <ul className="ledger__list">
          {column.leads.map((lead) => (
            <li key={lead.id}>
              <LeadLine lead={lead} selected={lead.id === selectedId} onSelect={onSelect} />
            </li>
          ))}
        </ul>
      )}

      {hidden > 0 ? (
        <p className="ledger__more">
          {hidden} more in this stage, not shown. Open a lead to see its history.
        </p>
      ) : null}
    </section>
  );
}

function LeadLine({
  lead,
  selected,
  onSelect,
}: {
  readonly lead: Lead;
  readonly selected: boolean;
  readonly onSelect: (id: string) => void;
}) {
  const who = lead.contactName ?? 'Unnamed contact';

  return (
    <button
      type="button"
      className="line"
      data-score={lead.score ?? 'none'}
      aria-current={selected}
      onClick={() => {
        onSelect(lead.id);
      }}
    >
      <span className="line__who">
        <span className="line__name">{who}</span>
        <span className="line__when">{shortSince(lead.stageChangedAt)}</span>
      </span>

      {lead.need ? <span className="line__need">{lead.need}</span> : null}

      <span className="line__marks">
        {lead.score ? (
          <span className="mark" data-score={lead.score}>
            {lead.score}
          </span>
        ) : null}
        {lead.capturedAutomatically ? (
          <span className="mark mark--draft" title="The assistant opened this lead">
            assistant
          </span>
        ) : null}
        {lead.assignedToName ? (
          <span className="mark mark--held">{lead.assignedToName}</span>
        ) : null}
      </span>
    </button>
  );
}

/** The stage order the board is drawn in, so a missing column still sits right. */
export function orderColumns(
  columns: readonly LeadColumn[],
  order: readonly LeadStage[],
): LeadColumn[] {
  return order.map(
    (stage) => columns.find((column) => column.stage === stage) ?? { stage, total: 0, leads: [] },
  );
}
