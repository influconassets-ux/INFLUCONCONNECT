# Build order

**Status: agreed with InfluCon leadership on 25 December 2026. Raised as change
request CR-01 against Scope of Work v1.0, which this supersedes for order only.**

The Scope of Work decides *what work is included*. This file decides *the order
it is built in*. Where the two disagree, this file wins and CR-01 records why.

Package and task numbers are **unchanged**. `1.6.5` still means the Razorpay
payment links task, in the tracker, in this document and in commit messages.
Only the sequence moves. Renumbering would break every existing trace.

---

## The order

### Stage A — Chat and support, end to end

Everything a customer touches in a conversation: receive, answer, capture the
lead, book, take the money, follow up. Nothing else starts until a real
business can be run on this alone.

| # | Package | State |
|---|---|---|
| 1 | 1.1 Platform base | done |
| 2 | 1.2 WhatsApp and website chat | done |
| 3 | 1.3 Team inbox | done |
| 4 | 1.4 Knowledge and AI agent | done, less 1.4.6 voice notes |
| 5 | 1.5 Leads | done |
| 6 | 1.6 Booking and payments — payment links, reminders | next |
| 7 | 1.7 Follow-ups — the automatic messages, with stop rules | |
| 8 | 1.8 Reports and admin panel | |
| 9 | 1.9 Release 1 testing | |
| 10 | 2.1 Pilot launch | |
| 11 | 2.2 Pilot review | |

Two packages from Scope of Work phase 3 belong to this stage by subject and are
built at its tail, after the pilot decision:

| # | Package | Note |
|---|---|---|
| 12 | 3.4 Instagram | a third chat channel; waits on Meta app review |
| 13 | 3.6 Stores and improvements | order status and cart recovery feed chat |

**Stage A is complete when** a pilot business handles its own enquiries on
WhatsApp and website chat, from first message to paid booking to follow-up,
with staff takeover, and the pilot targets in Scope of Work section 6 are met
for two weeks in a row.

### Stage B — Reaching out: leads, campaigns, calls

Only once there are real leads in the system worth reaching out to.

| # | Package | Note |
|---|---|---|
| 14 | 3.5 Campaigns and workflows | opted-in contacts only, from the lead records built in 1.5 |
| 15 | 4.1 Email and CRM | email channel and lead sync |
| 16 | 4.2 Voice calls | inbound first; outbound only after the calling-rules approval |

**Start 4.2.1, the calling-rules and legal check, at the beginning of stage B,
not when the package starts.** It is the longest outside dependency in the
project and nothing in 4.2 may ship without written approval.

**Stage B is complete when** a campaign reaches only opted-in contacts and
stops on opt-out, and the assistant answers an inbound call, books from it and
hands over.

### Stage C — Work Manager, last

Reading company work groups, listing tasks, getting the manager's approval,
assigning the work.

| # | Package |
|---|---|
| 17 | 3.1 Work Manager: collect and find work |
| 18 | 3.2 Work Manager: approve and assign |
| 19 | 3.3 Work Manager: track and report (includes 3.3.6, WhatsApp groups if approved) |

**Stage C is complete when** a group message becomes an approved, assigned and
tracked task, and the two-week manual comparison in 3.3.5 is reported.

### Closing

| # | Package |
|---|---|
| 20 | 4.3 Mobile app |
| 21 | 4.4 Final testing and handover |

---

## What changed against Scope of Work v1.0

| | Scope of Work v1.0 | This order |
|---|---|---|
| Work Manager (3.1–3.3) | weeks 17–24, release 2 | last feature stage, after calls |
| Campaigns (3.5) | weeks 18–22 | stage B, straight after the pilot |
| Voice calls (4.2) | weeks 25–30, release 3 | stage B, with calls |
| Email and CRM (4.1) | weeks 25–28 | stage B |
| Instagram (3.4), stores (3.6) | weeks 17–23 | tail of stage A, where they belong by subject |

Phase 1 and the pilot are untouched. The Scope of Work already put them first.

### Consequences leadership should accept with CR-01

- **Releases are redefined.** Release 1 is unchanged. Release 2 becomes
  campaigns, email and calls. Release 3 becomes Work Manager, mobile and
  handover.
- **Milestones M6 and M7 change meaning.** M6 was "Work Manager in internal
  use"; it becomes "campaigns and inbound calls live". M7 was "release 2
  ready"; its test is now the opt-out and calling tests, not the missed-task
  comparison. M8 absorbs the Work Manager comparison.
- **The calling-rules legal check moves forward by roughly six months of
  project time.** Scope of Work had it in week 26. It now gates stage B. If the
  adviser is slow, stage B delivers campaigns and email, and calls slip to
  stage C's slot.
- **The WhatsApp Official Business Account application (0.1.3) is no longer
  urgent for Work Manager**, which now sits at the end. It is still needed for
  3.3.6 and should not be withdrawn — the approval is slow and the application
  costs nothing to leave running.
- **Total effort does not change.** 436 estimated working days, 110 tasks, same
  packages. Only the sequence moves.

---

## Why this order holds up

Each stage is sellable on its own. Stage A is a complete product: a business
can answer, book and get paid without a single feature from B or C. Stage B
needs stage A's lead records to have anything to reach out to — campaigns
before leads would be a blast list, which is both useless and the thing the
Scope of Work excludes. Stage C shares the platform base and the Telegram and
WhatsApp plumbing with A and B but nothing else; it is the one part a customer
never sees, so it carries the least risk from waiting and the most risk from
shipping early, since Work Manager reads company groups and a mistake there is
a privacy incident rather than a missed reply.
