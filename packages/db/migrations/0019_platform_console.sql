-- ===========================================================================
-- 0019_platform_console.sql
--
-- What InfluCon can see and do across every customer.
--
-- The same discipline as 0018, and it matters more here because these
-- functions read many workspaces at once: narrow SECURITY DEFINER, pinned
-- search_path, revoked from PUBLIC, granted only to the application role,
-- and — the part that is a design decision rather than a convention —
-- aggregates only.
--
-- Nothing in this file returns a message body, a customer's name, a phone
-- number, a chat id, or a channel credential. An operator may learn that a
-- salon sent 1,240 replies last month and that one of its channels is
-- failing; they may not learn what any of those replies said. Reading a
-- conversation goes through the owner's support grant and the ordinary
-- inbox, under that workspace's own RLS, and nothing here shortens that
-- path.
--
-- A note on why the usage function takes a window rather than computing
-- "this month" itself: billing periods are the caller's business, the
-- caller knows the customer's timezone, and a function that silently means
-- "the last 30 days in UTC" is the kind of thing an invoice dispute is
-- made of.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Suspend, reactivate or close a customer.
--
-- Suspension is the lever that exists for non-payment, and it is deliberately
-- not a delete: the transcript stays, the channels stay, and reactivating
-- restores the account exactly. `provisioning` is not reachable from here —
-- it is the state a workspace starts in, not one an operator moves it to.
--
-- Returns the row count so the caller can tell "no such workspace" from
-- "done" without a second read.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_set_workspace_status(
  p_workspace_id uuid,
  p_status       workspace_status
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_updated int;
BEGIN
  IF p_status NOT IN ('active', 'suspended', 'closed') THEN
    RAISE EXCEPTION 'Status % cannot be set from the console', p_status
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE workspace SET status = p_status WHERE id = p_workspace_id;
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  RETURN v_updated > 0;
END;
$$;

REVOKE ALL ON FUNCTION app_set_workspace_status(uuid, workspace_status) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_set_workspace_status(uuid, workspace_status) TO influcon_app;

-- ---------------------------------------------------------------------------
-- Platform health: what is broken, across everybody.
--
-- One row. The question it answers is "is anything wrong right now", which
-- is the only question worth putting on a wall. Per-customer detail belongs
-- to the register, and the contents of anything counted here belong to the
-- customer.
--
-- Queue depth is absent on purpose: it lives in Redis, and asking Postgres
-- about it would be a lie. The API reads it from BullMQ and joins the two.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_platform_health()
RETURNS TABLE (
  workspaces_active      bigint,
  workspaces_suspended   bigint,
  channels_total         bigint,
  channels_in_error      bigint,
  channels_disconnected  bigint,
  messages_24h           bigint,
  replies_24h            bigint,
  failed_sends_24h       bigint,
  webhooks_failed_24h    bigint,
  conversations_waiting  bigint,
  oldest_wait_minutes    integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT
    (SELECT count(*) FROM workspace WHERE status = 'active'),
    (SELECT count(*) FROM workspace WHERE status = 'suspended'),
    (SELECT count(*) FROM channel),
    (SELECT count(*) FROM channel WHERE status = 'error'),
    (SELECT count(*) FROM channel WHERE status = 'disconnected'),
    (SELECT count(*) FROM message WHERE created_at > now() - interval '24 hours'),
    (SELECT count(*) FROM message
      WHERE created_at > now() - interval '24 hours'
        AND direction = 'outbound'
        AND kind = 'ai_reply'),
    (SELECT count(*) FROM message
      WHERE created_at > now() - interval '24 hours'
        AND delivery_status = 'failed'),
    (SELECT count(*) FROM webhook_event
      WHERE received_at > now() - interval '24 hours'
        AND state = 'failed'),
    (SELECT count(*) FROM conversation WHERE awaiting_reply_since IS NOT NULL),
    (SELECT coalesce(
       max(extract(epoch FROM now() - awaiting_reply_since) / 60)::int, 0)
       FROM conversation WHERE awaiting_reply_since IS NOT NULL);
$$;

REVOKE ALL ON FUNCTION app_platform_health() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_platform_health() TO influcon_app;

-- ---------------------------------------------------------------------------
-- Usage per customer, over a window.
--
-- What an invoice would be built from, if there were invoices: how many
-- messages arrived, how many the assistant answered, how many needed a
-- person, and how many model calls that cost. `model_calls` counts replies
-- carrying a `model_used` that is not the extractive fallback, because the
-- fallback quotes approved text and calls nobody's API.
--
-- Zero-usage customers are included rather than filtered out. A business
-- paying for a month in which it sent nothing is exactly the row somebody
-- needs to see.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_usage_by_workspace(p_from timestamptz, p_to timestamptz)
RETURNS TABLE (
  workspace_id    uuid,
  name            text,
  slug            text,
  status          workspace_status,
  inbound         bigint,
  ai_replies      bigint,
  staff_replies   bigint,
  model_calls     bigint,
  conversations   bigint,
  active_channels bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT w.id,
         w.name,
         w.slug,
         w.status,
         count(*) FILTER (WHERE m.direction = 'inbound'),
         count(*) FILTER (WHERE m.kind = 'ai_reply'),
         count(*) FILTER (WHERE m.kind = 'staff_reply'),
         count(*) FILTER (
           WHERE m.kind = 'ai_reply'
             AND m.model_used IS NOT NULL
             AND m.model_used <> 'extractive'
         ),
         count(DISTINCT m.conversation_id),
         (SELECT count(*) FROM channel c
           WHERE c.workspace_id = w.id AND c.status = 'connected')
    FROM workspace w
    LEFT JOIN message m
      ON m.workspace_id = w.id
     AND m.created_at >= p_from
     AND m.created_at <  p_to
   GROUP BY w.id, w.name, w.slug, w.status
   ORDER BY count(*) FILTER (WHERE m.direction = 'inbound') DESC, w.name;
$$;

REVOKE ALL ON FUNCTION app_usage_by_workspace(timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_usage_by_workspace(timestamptz, timestamptz) TO influcon_app;

-- ---------------------------------------------------------------------------
-- Support access: who can currently see inside whose account.
--
-- The console cannot create one of these. A grant's `granted_by` is an owner
-- of the workspace it covers, and that is the whole control: InfluCon asks
-- out of band, the owner opens the door, and it shuts by itself at
-- `expires_at`. There is deliberately no function here that creates a grant,
-- because a function InfluCon could call to grant itself access would make
-- the rest of this file decorative.
--
-- What the console can do is give access back early, which is why
-- app_revoke_support_grant exists and takes the revoking user: an operator
-- may end their own access and nobody else's.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_list_support_grants()
RETURNS TABLE (
  id              uuid,
  workspace_id    uuid,
  workspace_name  text,
  granted_by_name text,
  granted_to_id   uuid,
  granted_to_name text,
  reason          text,
  expires_at      timestamptz,
  revoked_at      timestamptz,
  created_at      timestamptz,
  live            boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT g.id,
         g.workspace_id,
         w.name,
         granter.name,
         g.granted_to,
         grantee.name,
         g.reason,
         g.expires_at,
         g.revoked_at,
         g.created_at,
         (g.revoked_at IS NULL AND g.expires_at > now())
    FROM support_grant g
    JOIN workspace w  ON w.id = g.workspace_id
    JOIN app_user granter ON granter.id = g.granted_by
    JOIN app_user grantee ON grantee.id = g.granted_to
   ORDER BY (g.revoked_at IS NULL AND g.expires_at > now()) DESC,
            g.created_at DESC
   LIMIT 200;
$$;

REVOKE ALL ON FUNCTION app_list_support_grants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_list_support_grants() TO influcon_app;

-- ---------------------------------------------------------------------------
-- Hand back access early.
--
-- Scoped to the grant's own grantee: an operator ends their access and
-- nobody else's, so one compromised operator account cannot quietly close
-- another's audit window. Already-revoked grants return false rather than
-- moving `revoked_at`, which keeps the first revocation the true one.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_revoke_support_grant(p_grant_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_updated int;
BEGIN
  UPDATE support_grant
     SET revoked_at = now()
   WHERE id = p_grant_id
     AND granted_to = p_user_id
     AND revoked_at IS NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

REVOKE ALL ON FUNCTION app_revoke_support_grant(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_revoke_support_grant(uuid, uuid) TO influcon_app;
