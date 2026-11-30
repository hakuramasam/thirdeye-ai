-- 0003_agent_audit_append_only.sql
-- Installs the append-only guard only after its table exists.
CREATE OR REPLACE FUNCTION agent_audit_events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'agent_audit_events is append-only (%; write a new event instead)', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS agent_audit_events_no_rewrite ON agent_audit_events;

CREATE TRIGGER agent_audit_events_no_rewrite
  BEFORE UPDATE OR DELETE ON agent_audit_events
  FOR EACH ROW EXECUTE FUNCTION agent_audit_events_append_only();
