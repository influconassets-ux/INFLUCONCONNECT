/**
 * Time, written the way the person at the counter reads it.
 *
 * Time is the whole subject of this screen: how long someone has waited,
 * how long is left to answer, how long before a held conversation goes
 * back to the assistant. So durations are short and absolute — "18m", not
 * "about eighteen minutes ago" — and they never round upward into
 * reassurance. A customer who has waited 119 seconds has waited 1m, not
 * "just now".
 */

export type Pressure = 'calm' | 'waiting' | 'late' | 'overdue';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "4m", "2h", "3d". Empty for nothing. */
export function shortSince(iso: string | null, now: number = Date.now()): string {
  if (!iso) return '';
  const elapsed = now - new Date(iso).getTime();
  if (Number.isNaN(elapsed)) return '';
  return shortDuration(elapsed);
}

/** "4m", "2h 10m", "3d". Used for both elapsed and remaining. */
export function shortDuration(ms: number): string {
  const amount = Math.max(0, ms);

  if (amount < MINUTE) return 'now';
  if (amount < HOUR) return `${String(Math.floor(amount / MINUTE))}m`;
  if (amount < DAY) {
    const hours = Math.floor(amount / HOUR);
    const minutes = Math.floor((amount % HOUR) / MINUTE);
    return minutes === 0 ? `${String(hours)}h` : `${String(hours)}h ${String(minutes)}m`;
  }
  return `${String(Math.floor(amount / DAY))}d`;
}

/**
 * How hard this conversation is pressing.
 *
 * Thresholds come from the workspace's own settings, so a late-night salon
 * and a clinic can disagree about what "late" means without a code change.
 */
export function pressureOf(
  awaitingReplySince: string | null,
  alertMinutes: number,
  now: number = Date.now(),
): Pressure {
  if (!awaitingReplySince) return 'calm';

  const waited = now - new Date(awaitingReplySince).getTime();
  if (Number.isNaN(waited)) return 'calm';

  if (waited >= alertMinutes * 3 * MINUTE) return 'overdue';
  if (waited >= alertMinutes * MINUTE) return 'late';
  return 'waiting';
}

/** A clock time for a transcript line: "14:05". */
export function clockTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

/** "Today", "Yesterday", or a date, for grouping a transcript. */
export function dayLabel(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';

  const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  const yesterday = new Date(now.getTime() - DAY);

  if (sameDay(at, now)) return 'Today';
  if (sameDay(at, yesterday)) return 'Yesterday';
  return at.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

/** The channel, named the way staff name it. */
export function channelName(kind: string): string {
  switch (kind) {
    case 'whatsapp':
      return 'WhatsApp';
    case 'web_widget':
      return 'Website chat';
    case 'telegram':
      return 'Telegram';
    case 'instagram':
      return 'Instagram';
    case 'email':
      return 'Email';
    case 'voice':
      return 'Call';
    default:
      return kind;
  }
}

/** Why a conversation was handed to a person, in plain words. */
export function handoverWords(reason: string | null): string {
  switch (reason) {
    case 'customer_requested':
      return 'they asked for a person';
    case 'sensitive_topic':
      return 'a sensitive subject';
    case 'low_confidence':
      return 'the assistant was unsure';
    case 'no_source':
      return 'no approved answer';
    case 'refund_or_complaint':
      return 'a refund or complaint';
    case 'safety_risk':
      return 'a safety concern';
    case 'model_unavailable':
      return 'the assistant was unavailable';
    case 'staff_initiated':
      return 'you picked it up';
    default:
      return 'handed over';
  }
}

/**
 * What to call someone who has not given a name.
 *
 * WhatsApp usually gives us a profile name and the website widget gives us
 * nothing at all, so the fallback has to depend on where they arrived from
 * — "Website visitor" against a phone number reads as a bug.
 */
export function displayName(name: string | null, channelKind: string): string {
  if (name) return name;
  return channelKind === 'web_widget' ? 'Website visitor' : `${channelName(channelKind)} contact`;
}

/**
 * What a pipeline stage is called on the board.
 *
 * The database calls the last two 'completed' and 'lost'. An owner reading a
 * column heading is counting work and money, so they read "Done" and "Lost"
 * — and 'new' becomes "New enquiry", because a column headed "New" next to
 * four others does not say new what.
 */
export function stageName(stage: string): string {
  switch (stage) {
    case 'new':
      return 'New enquiry';
    case 'interested':
      return 'Interested';
    case 'booked':
      return 'Booked';
    case 'completed':
      return 'Done';
    case 'lost':
      return 'Lost';
    default:
      return stage;
  }
}

/**
 * A scoring signal in the customer's terms, not the rule's name.
 *
 * These are shown beside the customer's own words, so they read as a
 * sentence about what happened: "asked to book" above the line where they
 * asked. The negative ones are worded plainly too — an owner needs to see
 * why a lead cooled as readily as why it warmed.
 */
export function signalWords(kind: string): string {
  switch (kind) {
    case 'asked_to_book':
      return 'asked to book';
    case 'asked_the_price':
      return 'asked the price';
    case 'gave_a_date':
      return 'gave a date';
    case 'asked_to_be_called':
      return 'asked for a call';
    case 'named_a_service':
      return 'named a service';
    case 'came_back':
      return 'came back';
    case 'replied_often':
      return 'kept replying';
    case 'went_quiet':
      return 'went quiet';
    case 'said_too_expensive':
      return 'said it was too expensive';
    case 'just_looking':
      return 'said they were just looking';
    default:
      return kind.replace(/_/g, ' ');
  }
}
