import type { SqlDatabase } from './client.js';

/**
 * Cloud schema (ARCHITECTURE §9.1). Run as the schema owner, which must bypass RLS (superuser in PGlite;
 * in production a dedicated owner role with BYPASSRLS). The app connects as a member of devsync_app (NOBYPASSRLS).
 */
export const CLOUD_MIGRATIONS: ReadonlyArray<{ id: string; up: string }> = [
  {
    id: '0001_identity_tenancy',
    up: `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'devsync_app') THEN
    CREATE ROLE devsync_app NOLOGIN NOBYPASSRLS;
  END IF;
END $$;

-- ── Identity (not tenant data: no RLS; reached only through the auth module) ─────────────
CREATE TABLE users (
  id                 uuid PRIMARY KEY,
  email_normalized   text NOT NULL UNIQUE,
  email_display      text NOT NULL,
  email_verified_at  timestamptz,
  password_hash      text NOT NULL,
  display_name       text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 100),
  disabled_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE oauth_accounts (
  id                uuid PRIMARY KEY,
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider          text NOT NULL,
  provider_user_id  text NOT NULL,
  UNIQUE (provider, provider_user_id)
);
CREATE INDEX oauth_accounts_user ON oauth_accounts(user_id);
CREATE TABLE user_sessions (
  id                   uuid PRIMARY KEY,
  user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash           text NOT NULL UNIQUE,
  created_at           timestamptz NOT NULL DEFAULT now(),
  last_seen_at         timestamptz NOT NULL DEFAULT now(),
  idle_expires_at      timestamptz NOT NULL,
  absolute_expires_at  timestamptz NOT NULL,
  revoked_at           timestamptz,
  ip_hash              text,
  user_agent           text
);
CREATE INDEX user_sessions_user ON user_sessions(user_id);
CREATE TABLE devices (
  id               uuid PRIMARY KEY,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  platform         text NOT NULL,
  sign_public_key  text NOT NULL UNIQUE,
  kx_public_key    text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz,
  revoked_at       timestamptz,
  revoked_reason   text
);
CREATE INDEX devices_user ON devices(user_id);
CREATE TABLE device_refresh_tokens (
  id          uuid PRIMARY KEY,
  device_id   uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  family_id   uuid NOT NULL,
  token_hash  text NOT NULL UNIQUE,
  parent_id   uuid REFERENCES device_refresh_tokens(id),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_refresh_tokens_device ON device_refresh_tokens(device_id);
CREATE INDEX device_refresh_tokens_family ON device_refresh_tokens(family_id);
CREATE TABLE authentication_tokens (
  id              uuid PRIMARY KEY,
  user_id         uuid REFERENCES users(id) ON DELETE CASCADE,
  purpose         text NOT NULL CHECK (purpose IN ('email_verify', 'password_reset', 'device_code')),
  token_hash      text NOT NULL UNIQUE,
  user_code       text UNIQUE,
  expires_at      timestamptz NOT NULL,
  approved_at     timestamptz,
  consumed_at     timestamptz,
  last_polled_at  timestamptz,
  metadata        jsonb NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX authentication_tokens_user ON authentication_tokens(user_id);

-- ── Tenancy ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE organizations (
  id             uuid PRIMARY KEY,
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  slug           text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  owner_user_id  uuid NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz
);
CREATE TABLE organization_members (
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'MEMBER')),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX organization_members_user ON organization_members(user_id);
CREATE TABLE organization_roles (
  id           uuid PRIMARY KEY,
  org_id       uuid REFERENCES organizations(id) ON DELETE CASCADE,
  name         text NOT NULL,
  permissions  jsonb NOT NULL DEFAULT '[]'
);
CREATE TABLE teams (
  id      uuid PRIMARY KEY,
  org_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name    text NOT NULL,
  UNIQUE (org_id, id)
);
CREATE TABLE projects (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL REFERENCES organizations(id),
  team_id           uuid,
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  description       text CHECK (length(description) <= 2000),
  project_type      text,
  tech_stack        jsonb NOT NULL DEFAULT '[]',
  repo_fingerprint  text,
  default_branch    text,
  visibility        text NOT NULL DEFAULT 'private' CHECK (visibility = 'private'),
  created_by        uuid NOT NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, team_id) REFERENCES teams(org_id, id)
);
CREATE INDEX projects_org ON projects(org_id);
CREATE TABLE project_members (
  org_id      uuid NOT NULL,
  project_id  uuid NOT NULL,
  user_id     uuid NOT NULL,
  role        text NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  added_by    uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX project_members_user ON project_members(user_id);
CREATE TABLE project_roles (
  id           uuid PRIMARY KEY,
  project_id   uuid REFERENCES projects(id) ON DELETE CASCADE,
  name         text NOT NULL,
  permissions  jsonb NOT NULL DEFAULT '[]'
);
CREATE TABLE project_invitations (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL,
  project_id        uuid NOT NULL,
  email_normalized  text NOT NULL,
  role              text NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')),
  token_hash        text NOT NULL UNIQUE,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'expired', 'revoked', 'declined')),
  invited_by        uuid NOT NULL REFERENCES users(id),
  expires_at        timestamptz NOT NULL,
  accepted_by       uuid REFERENCES users(id),
  accepted_at       timestamptz,
  revoked_by        uuid REFERENCES users(id),
  revoked_at        timestamptz,
  declined_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  -- Why acceptances failed, visible only to the project's managers (§6, Test 13).
  failed_attempts      integer NOT NULL DEFAULT 0,
  last_failure_reason  text,
  last_failure_at      timestamptz,
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX project_invitations_one_pending ON project_invitations(project_id, email_normalized) WHERE status = 'pending';
CREATE INDEX project_invitations_email ON project_invitations(email_normalized);
CREATE TABLE project_settings (
  org_id      uuid NOT NULL,
  project_id  uuid PRIMARY KEY,
  settings    jsonb NOT NULL DEFAULT '{}',
  version     integer NOT NULL DEFAULT 1,
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE
);

-- ── Security ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE audit_logs (
  id               uuid PRIMARY KEY,
  org_id           uuid,
  project_id       uuid,
  actor_user_id    uuid,
  actor_device_id  uuid,
  action           text NOT NULL,
  target_type      text,
  target_id        text,
  outcome          text NOT NULL CHECK (outcome IN ('success', 'failure', 'denied')),
  ip_hash          text,
  at               timestamptz NOT NULL DEFAULT now(),
  metadata         jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_logs_org ON audit_logs(org_id, at);
CREATE TABLE security_events (
  id        uuid PRIMARY KEY,
  user_id   uuid,
  kind      text NOT NULL,
  severity  text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  at        timestamptz NOT NULL DEFAULT now(),
  details   jsonb NOT NULL DEFAULT '{}'
);

-- ── Invariants enforced by triggers ──────────────────────────────────────────────────────
CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is immutable', TG_ARGV[0] USING ERRCODE = 'check_violation'; END $$;

CREATE FUNCTION projects_org_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'a project cannot move between organizations' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER projects_org_fixed BEFORE UPDATE ON projects FOR EACH ROW EXECUTE FUNCTION projects_org_fixed();

CREATE FUNCTION invitation_terms_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.email_normalized IS DISTINCT FROM OLD.email_normalized OR NEW.role IS DISTINCT FROM OLD.role
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash OR NEW.invited_by IS DISTINCT FROM OLD.invited_by
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'invitation terms are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'pending' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'invitation is no longer pending' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invitation_terms_fixed BEFORE UPDATE ON project_invitations FOR EACH ROW EXECUTE FUNCTION invitation_terms_fixed();

CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION forbid_change('audit log');

-- ── RLS helpers (SECURITY DEFINER: they read membership without recursing into policies) ─
CREATE FUNCTION app_user_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;
CREATE FUNCTION app_user_email() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.user_email', true), '') $$;

CREATE FUNCTION app_org_role(p_org uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT m.role FROM organization_members m JOIN organizations o ON o.id = m.org_id
  WHERE m.org_id = p_org AND m.user_id = app_user_id() AND m.status = 'active' AND o.deleted_at IS NULL
$$;

-- Org OWNER is implicitly OWNER of every project in the org (recovery, §4).
CREATE FUNCTION app_project_role(p_project uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(
    (SELECT 'OWNER' FROM organization_members om
      WHERE om.org_id = p.org_id AND om.user_id = app_user_id() AND om.role = 'OWNER' AND om.status = 'active'),
    (SELECT pm.role FROM project_members pm
       JOIN organization_members om ON om.org_id = pm.org_id AND om.user_id = pm.user_id AND om.status = 'active'
      WHERE pm.project_id = p.id AND pm.user_id = app_user_id() AND pm.status = 'active'))
  FROM projects p JOIN organizations o ON o.id = p.org_id
  WHERE p.id = p_project AND p.deleted_at IS NULL AND o.deleted_at IS NULL
$$;

-- "Created by me in this transaction and still empty": lets a creator add themselves as the first OWNER, once.
CREATE FUNCTION app_org_bootstrap(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM organizations WHERE id = p_org AND owner_user_id = app_user_id() AND created_at = now())
     AND NOT EXISTS (SELECT 1 FROM organization_members WHERE org_id = p_org)
$$;
CREATE FUNCTION app_project_bootstrap(p_project uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM projects WHERE id = p_project AND created_by = app_user_id() AND created_at = now())
     AND NOT EXISTS (SELECT 1 FROM project_members WHERE project_id = p_project)
$$;

-- An invitation for this user accepted in this very transaction (now() is the transaction start time).
CREATE FUNCTION app_invitation_accepted_now(p_project uuid, p_role text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM project_invitations
    WHERE project_id = p_project AND role = p_role AND status = 'accepted' AND accepted_by = app_user_id() AND accepted_at = now())
$$;
CREATE FUNCTION app_org_invitation_accepted_now(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM project_invitations
    WHERE org_id = p_org AND status = 'accepted' AND accepted_by = app_user_id() AND accepted_at = now())
$$;

-- Called after a failed acceptance, in its own transaction. Records the reason for the inviter without
-- telling the caller anything (the caller can't see the invitation, and the function returns nothing).
CREATE FUNCTION record_invitation_failure(p_token_hash text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  inv project_invitations%ROWTYPE;
  u_email text;
  u_verified boolean;
  reason text;
BEGIN
  SELECT * INTO inv FROM project_invitations WHERE token_hash = p_token_hash;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT email_normalized, email_verified_at IS NOT NULL INTO u_email, u_verified FROM users WHERE id = app_user_id();
  reason := CASE
    WHEN inv.status <> 'pending' THEN 'not_pending:' || inv.status
    WHEN inv.expires_at <= now() THEN 'expired'
    WHEN NOT coalesce(u_verified, false) THEN 'email_unverified'
    WHEN u_email IS DISTINCT FROM inv.email_normalized THEN 'email_mismatch'
    ELSE 'unknown' END;
  UPDATE project_invitations SET failed_attempts = failed_attempts + 1, last_failure_reason = reason, last_failure_at = now() WHERE id = inv.id;
  INSERT INTO audit_logs (id, org_id, project_id, actor_user_id, action, target_type, target_id, outcome, metadata)
  VALUES (gen_random_uuid(), inv.org_id, inv.project_id, app_user_id(), 'invitation.accept_failed', 'invitation', inv.id::text, 'denied',
          jsonb_build_object('reason', reason));
END $$;

-- ── Row-level security ───────────────────────────────────────────────────────────────────
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY org_select ON organizations FOR SELECT TO devsync_app USING (app_org_role(id) IS NOT NULL);
CREATE POLICY org_insert ON organizations FOR INSERT TO devsync_app WITH CHECK (owner_user_id = app_user_id());
CREATE POLICY org_update ON organizations FOR UPDATE TO devsync_app USING (app_org_role(id) = 'OWNER') WITH CHECK (true);

ALTER TABLE organization_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_members FORCE ROW LEVEL SECURITY;
CREATE POLICY om_select ON organization_members FOR SELECT TO devsync_app USING (app_org_role(org_id) IS NOT NULL);
CREATE POLICY om_insert ON organization_members FOR INSERT TO devsync_app WITH CHECK (
  (app_org_role(org_id) IN ('OWNER', 'ADMIN') AND (role <> 'OWNER' OR app_org_role(org_id) = 'OWNER'))
  OR (user_id = app_user_id() AND role = 'OWNER' AND app_org_bootstrap(org_id))
  OR (user_id = app_user_id() AND role = 'MEMBER' AND app_org_invitation_accepted_now(org_id)));
CREATE POLICY om_update ON organization_members FOR UPDATE TO devsync_app
  USING (app_org_role(org_id) IN ('OWNER', 'ADMIN') AND (role <> 'OWNER' OR app_org_role(org_id) = 'OWNER'))
  WITH CHECK (role <> 'OWNER' OR app_org_role(org_id) = 'OWNER');
CREATE POLICY om_delete ON organization_members FOR DELETE TO devsync_app
  USING ((app_org_role(org_id) IN ('OWNER', 'ADMIN') AND (role <> 'OWNER' OR app_org_role(org_id) = 'OWNER')) OR user_id = app_user_id());

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
CREATE POLICY p_select ON projects FOR SELECT TO devsync_app USING (app_project_role(id) IS NOT NULL);
CREATE POLICY p_insert ON projects FOR INSERT TO devsync_app
  WITH CHECK (created_by = app_user_id() AND app_org_role(org_id) IN ('OWNER', 'ADMIN'));
CREATE POLICY p_update ON projects FOR UPDATE TO devsync_app USING (app_project_role(id) IN ('OWNER', 'ADMIN')) WITH CHECK (true);

ALTER TABLE project_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_members FORCE ROW LEVEL SECURITY;
CREATE POLICY pm_select ON project_members FOR SELECT TO devsync_app USING (app_project_role(project_id) IS NOT NULL);
CREATE POLICY pm_insert ON project_members FOR INSERT TO devsync_app WITH CHECK (
  (app_project_role(project_id) IN ('OWNER', 'ADMIN') AND (role <> 'OWNER' OR app_project_role(project_id) = 'OWNER'))
  OR (user_id = app_user_id() AND role = 'OWNER' AND app_project_bootstrap(project_id))
  OR (user_id = app_user_id() AND app_invitation_accepted_now(project_id, role)));
CREATE POLICY pm_update ON project_members FOR UPDATE TO devsync_app
  USING (app_project_role(project_id) IN ('OWNER', 'ADMIN') AND (role <> 'OWNER' OR app_project_role(project_id) = 'OWNER'))
  WITH CHECK (role <> 'OWNER' OR app_project_role(project_id) = 'OWNER');
CREATE POLICY pm_delete ON project_members FOR DELETE TO devsync_app
  USING ((app_project_role(project_id) IN ('OWNER', 'ADMIN') AND (role <> 'OWNER' OR app_project_role(project_id) = 'OWNER')) OR user_id = app_user_id());

ALTER TABLE project_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY pi_select ON project_invitations FOR SELECT TO devsync_app
  USING (app_project_role(project_id) IN ('OWNER', 'ADMIN') OR email_normalized = app_user_email());
CREATE POLICY pi_insert ON project_invitations FOR INSERT TO devsync_app WITH CHECK (
  invited_by = app_user_id() AND app_project_role(project_id) IN ('OWNER', 'ADMIN')
  AND (role <> 'OWNER' OR app_project_role(project_id) = 'OWNER'));
CREATE POLICY pi_update ON project_invitations FOR UPDATE TO devsync_app
  USING (app_project_role(project_id) IN ('OWNER', 'ADMIN') OR email_normalized = app_user_email())
  WITH CHECK (accepted_by IS NULL OR accepted_by = app_user_id());

ALTER TABLE project_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY ps_select ON project_settings FOR SELECT TO devsync_app USING (app_project_role(project_id) IS NOT NULL);
CREATE POLICY ps_write ON project_settings FOR INSERT TO devsync_app WITH CHECK (app_project_role(project_id) IN ('OWNER', 'ADMIN'));
CREATE POLICY ps_update ON project_settings FOR UPDATE TO devsync_app USING (app_project_role(project_id) IN ('OWNER', 'ADMIN'));

ALTER TABLE teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE teams FORCE ROW LEVEL SECURITY;
CREATE POLICY teams_select ON teams FOR SELECT TO devsync_app USING (app_org_role(org_id) IS NOT NULL);
ALTER TABLE organization_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY or_select ON organization_roles FOR SELECT TO devsync_app USING (org_id IS NULL OR app_org_role(org_id) IS NOT NULL);
ALTER TABLE project_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY pr_select ON project_roles FOR SELECT TO devsync_app USING (project_id IS NULL OR app_project_role(project_id) IS NOT NULL);

ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_insert ON audit_logs FOR INSERT TO devsync_app WITH CHECK (true);
CREATE POLICY audit_select ON audit_logs FOR SELECT TO devsync_app USING (org_id IS NOT NULL AND app_org_role(org_id) IN ('OWNER', 'ADMIN'));

ALTER TABLE security_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE security_events FORCE ROW LEVEL SECURITY;
CREATE POLICY security_events_insert ON security_events FOR INSERT TO devsync_app WITH CHECK (true);

-- ── Grants: the app role gets only what it needs; audit and security logs are insert-only ─
GRANT USAGE ON SCHEMA public TO devsync_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON users, oauth_accounts, user_sessions, devices, device_refresh_tokens, authentication_tokens,
  organizations, organization_members, teams, organization_roles, projects, project_members, project_roles,
  project_invitations, project_settings TO devsync_app;
GRANT SELECT, INSERT ON audit_logs TO devsync_app;
GRANT INSERT ON security_events TO devsync_app;
`,
  },
  {
    // Phase 8: sync and end-to-end encryption keys (§9.1 "Sync and crypto", §13). The cloud stores ciphertext and
    // wrapped keys only; it can check who sent what, in which order, but can't read any event.
    id: '0002_sync',
    up: `
CREATE TABLE project_key_epochs (
  org_id             uuid NOT NULL,
  project_id         uuid NOT NULL,
  epoch              int  NOT NULL CHECK (epoch >= 1),
  created_by_device  uuid NOT NULL REFERENCES devices(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, epoch),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id)
);
CREATE TABLE project_key_grants (
  org_id                uuid NOT NULL,
  project_id            uuid NOT NULL,
  epoch                 int  NOT NULL,
  device_id             uuid NOT NULL REFERENCES devices(id),
  ephemeral_public_key  text NOT NULL,
  wrapped_key           text NOT NULL,
  wrapped_by_device     uuid NOT NULL REFERENCES devices(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, epoch, device_id),
  FOREIGN KEY (project_id, epoch) REFERENCES project_key_epochs(project_id, epoch),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id)
);
-- The newest server_seq of each project; the row lock serializes pushes to one project.
CREATE TABLE sync_heads (
  org_id      uuid NOT NULL,
  project_id  uuid PRIMARY KEY,
  last_seq    bigint NOT NULL DEFAULT 0,
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id)
);
CREATE TABLE sync_events (
  org_id          uuid NOT NULL,
  project_id      uuid NOT NULL,
  server_seq      bigint NOT NULL,
  event_id        uuid NOT NULL UNIQUE,
  device_id       uuid NOT NULL REFERENCES devices(id),
  author_user_id  uuid NOT NULL REFERENCES users(id),
  device_seq      bigint NOT NULL,
  lamport         bigint NOT NULL,
  prev_hash       text,
  wire_hash       text NOT NULL,
  event_type      text NOT NULL,
  key_epoch       int  NOT NULL,
  header          jsonb NOT NULL,
  ciphertext      text NOT NULL,
  signature       text NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, server_seq),
  UNIQUE (project_id, device_id, device_seq),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id)
);
CREATE INDEX sync_events_device ON sync_events(project_id, device_id, device_seq DESC);

CREATE TRIGGER sync_events_append_only BEFORE UPDATE OR DELETE ON sync_events FOR EACH ROW EXECUTE FUNCTION forbid_change('sync event');
CREATE TRIGGER key_epochs_append_only BEFORE UPDATE OR DELETE ON project_key_epochs FOR EACH ROW EXECUTE FUNCTION forbid_change('key epoch');
CREATE TRIGGER key_grants_append_only BEFORE UPDATE OR DELETE ON project_key_grants FOR EACH ROW EXECUTE FUNCTION forbid_change('key grant');

-- The project role of any user (app_project_role is the caller's). Used to decide which devices may hold keys.
CREATE FUNCTION project_role_of(p_project uuid, p_user uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(
    (SELECT 'OWNER' FROM organization_members om
      WHERE om.org_id = p.org_id AND om.user_id = p_user AND om.role = 'OWNER' AND om.status = 'active'),
    (SELECT pm.role FROM project_members pm
       JOIN organization_members om ON om.org_id = pm.org_id AND om.user_id = pm.user_id AND om.status = 'active'
      WHERE pm.project_id = p.id AND pm.user_id = p_user AND pm.status = 'active'))
  FROM projects p JOIN organizations o ON o.id = p.org_id
  WHERE p.id = p_project AND p.deleted_at IS NULL AND o.deleted_at IS NULL
$$;

-- The device registry of a project, for its members only: devices of current members (they may hold keys) and
-- every device that ever shared an event (so its signatures can still be checked after it or its user left).
CREATE FUNCTION app_project_devices(p_project uuid)
RETURNS TABLE (device_id uuid, user_id uuid, sign_public_key text, kx_public_key text, revoked boolean, member_role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT d.id, d.user_id, d.sign_public_key, d.kx_public_key, d.revoked_at IS NOT NULL, project_role_of(p_project, d.user_id)
    FROM devices d
   WHERE app_project_role(p_project) IS NOT NULL
     AND (project_role_of(p_project, d.user_id) IS NOT NULL
          OR EXISTS (SELECT 1 FROM sync_events s WHERE s.project_id = p_project AND s.device_id = d.id))
$$;

ALTER TABLE project_key_epochs ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_key_epochs FORCE ROW LEVEL SECURITY;
CREATE POLICY pke_select ON project_key_epochs FOR SELECT TO devsync_app USING (app_project_role(project_id) IS NOT NULL);
CREATE POLICY pke_insert ON project_key_epochs FOR INSERT TO devsync_app WITH CHECK (app_project_role(project_id) IS NOT NULL);
ALTER TABLE project_key_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_key_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY pkg_select ON project_key_grants FOR SELECT TO devsync_app USING (app_project_role(project_id) IS NOT NULL);
CREATE POLICY pkg_insert ON project_key_grants FOR INSERT TO devsync_app WITH CHECK (app_project_role(project_id) IS NOT NULL);
ALTER TABLE sync_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_heads FORCE ROW LEVEL SECURITY;
CREATE POLICY sh_select ON sync_heads FOR SELECT TO devsync_app USING (app_project_role(project_id) IS NOT NULL);
CREATE POLICY sh_insert ON sync_heads FOR INSERT TO devsync_app WITH CHECK (app_project_role(project_id) IS NOT NULL);
CREATE POLICY sh_update ON sync_heads FOR UPDATE TO devsync_app USING (app_project_role(project_id) IS NOT NULL) WITH CHECK (app_project_role(project_id) IS NOT NULL);
ALTER TABLE sync_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_events FORCE ROW LEVEL SECURITY;
CREATE POLICY se_select ON sync_events FOR SELECT TO devsync_app USING (app_project_role(project_id) IS NOT NULL);
CREATE POLICY se_insert ON sync_events FOR INSERT TO devsync_app
  WITH CHECK (app_project_role(project_id) IS NOT NULL AND author_user_id = app_user_id());

GRANT SELECT, INSERT ON project_key_epochs, project_key_grants, sync_events TO devsync_app;
GRANT SELECT, INSERT, UPDATE ON sync_heads TO devsync_app;
GRANT EXECUTE ON FUNCTION app_project_devices(uuid), project_role_of(uuid, uuid) TO devsync_app;
`,
  },
  {
    // Phase 10: shared state for several cloud instances.
    id: '0003_multi_instance',
    up: `
-- Token buckets shared by every instance (keys are hashed: no emails or addresses stored).
CREATE TABLE rate_limit_buckets (
  name    text NOT NULL,
  key     text NOT NULL,
  tokens  double precision NOT NULL,
  allowed boolean NOT NULL,
  at      timestamptz NOT NULL,
  PRIMARY KEY (name, key)
);
CREATE INDEX rate_limit_buckets_at ON rate_limit_buckets(at);
`,
  },
  {
    // Phase 10: plans and limits per organization, usage, and the billing webhook outbox.
    id: '0004_plans_billing',
    up: `
CREATE TABLE org_plans (
  org_id      uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  plan        text NOT NULL CHECK (length(plan) BETWEEN 1 AND 50),
  -- {"projects": n|null, "members": n|null, "eventsPerMonth": n|null}; null or missing = no limit
  limits      jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE org_usage (
  org_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  month   date NOT NULL,
  events  bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, month)
);
-- Billing-relevant changes, delivered to the operator's webhook by any instance (claimed rows, retried).
-- Ids and counts only: no names, emails or project content.
CREATE TABLE billing_outbox (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL,
  kind             text NOT NULL,
  data             jsonb NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now(),
  attempts         int NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz,
  failed_at        timestamptz,
  last_error       text
);
CREATE INDEX billing_outbox_due ON billing_outbox(next_attempt_at) WHERE delivered_at IS NULL AND failed_at IS NULL;

ALTER TABLE org_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY op_select ON org_plans FOR SELECT TO devsync_app USING (app_org_role(org_id) IS NOT NULL);
CREATE POLICY ou_select ON org_usage FOR SELECT TO devsync_app USING (app_org_role(org_id) IN ('OWNER', 'ADMIN'));
-- Requests may add billing notices for organizations they act in; only the cloud's own connection reads them.
CREATE POLICY bo_insert ON billing_outbox FOR INSERT TO devsync_app WITH CHECK (app_org_role(org_id) IS NOT NULL);
GRANT SELECT ON org_plans, org_usage TO devsync_app;
GRANT INSERT ON billing_outbox TO devsync_app;

/**
 * What an organization uses, for limit checks. Callable by its members, and by someone with an invitation into it
 * (accepting one is when the member count matters).
 */
CREATE FUNCTION app_org_counts(p_org uuid) RETURNS TABLE (projects bigint, members bigint, pending bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT
    (SELECT count(*) FROM projects WHERE org_id = p_org AND deleted_at IS NULL),
    (SELECT count(*) FROM organization_members WHERE org_id = p_org),
    (SELECT count(DISTINCT i.email_normalized) FROM project_invitations i
       WHERE i.org_id = p_org AND i.status = 'pending' AND i.expires_at > now()
         AND NOT EXISTS (SELECT 1 FROM organization_members m JOIN users u ON u.id = m.user_id
                         WHERE m.org_id = p_org AND u.email_normalized = i.email_normalized))
  WHERE app_org_role(p_org) IS NOT NULL
     OR EXISTS (SELECT 1 FROM project_invitations i WHERE i.org_id = p_org AND i.email_normalized = app_user_email() AND i.status = 'pending');
$$;

/** Count \`n\` synced events against this month's allowance; false (and nothing counted) when it would exceed \`p_max\`. */
CREATE FUNCTION app_use_events(p_org uuid, p_n int, p_max bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  used bigint;
BEGIN
  IF app_org_role(p_org) IS NULL OR p_n < 1 THEN
    RETURN false;
  END IF;
  INSERT INTO org_usage (org_id, month, events) VALUES (p_org, date_trunc('month', now())::date, 0) ON CONFLICT DO NOTHING;
  UPDATE org_usage SET events = events + p_n
   WHERE org_id = p_org AND month = date_trunc('month', now())::date AND (p_max IS NULL OR events + p_n <= p_max)
   RETURNING events INTO used;
  RETURN used IS NOT NULL;
END;
$$;
REVOKE ALL ON FUNCTION app_org_counts(uuid), app_use_events(uuid, int, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_org_counts(uuid), app_use_events(uuid, int, bigint) TO devsync_app;
`,
  },
  {
    // Phase 10: teams. A team is a group of organization members; a team granted a role on a project gives that role
    // to every member. A person's project role is the highest of: org OWNER (recovery), direct membership, team grants.
    // project_role_of is the one place this is decided; RLS, access checks, key holders and revocation all use it.
    id: '0005_teams',
    up: `
ALTER TABLE teams ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE teams ADD CONSTRAINT teams_name_length CHECK (length(name) BETWEEN 1 AND 100);
CREATE UNIQUE INDEX teams_org_name ON teams(org_id, lower(name));

CREATE TABLE team_members (
  org_id      uuid NOT NULL,
  team_id     uuid NOT NULL,
  user_id     uuid NOT NULL,
  added_by    uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, user_id),
  FOREIGN KEY (org_id, team_id) REFERENCES teams(org_id, id) ON DELETE CASCADE,
  -- Leaving the organization leaves its teams.
  FOREIGN KEY (org_id, user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX team_members_user ON team_members(user_id);

-- Ownership stays personal: a team can't be granted OWNER.
CREATE TABLE project_team_grants (
  org_id      uuid NOT NULL,
  project_id  uuid NOT NULL,
  team_id     uuid NOT NULL,
  role        text NOT NULL CHECK (role IN ('ADMIN', 'DEVELOPER', 'VIEWER')),
  added_by    uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, team_id),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, team_id) REFERENCES teams(org_id, id) ON DELETE CASCADE
);
CREATE INDEX project_team_grants_team ON project_team_grants(team_id);

CREATE FUNCTION project_role_rank(p_role text) RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_role WHEN 'OWNER' THEN 4 WHEN 'ADMIN' THEN 3 WHEN 'DEVELOPER' THEN 2 WHEN 'VIEWER' THEN 1 ELSE 0 END
$$;

-- The highest role this user has on the project, from any source.
CREATE OR REPLACE FUNCTION project_role_of(p_project uuid, p_user uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT r.role
    FROM projects p JOIN organizations o ON o.id = p.org_id
    CROSS JOIN LATERAL (
      SELECT 'OWNER' AS role FROM organization_members om
       WHERE om.org_id = p.org_id AND om.user_id = p_user AND om.role = 'OWNER' AND om.status = 'active'
      UNION ALL
      SELECT pm.role FROM project_members pm
        JOIN organization_members om ON om.org_id = pm.org_id AND om.user_id = pm.user_id AND om.status = 'active'
       WHERE pm.project_id = p.id AND pm.user_id = p_user AND pm.status = 'active'
      UNION ALL
      SELECT g.role FROM project_team_grants g
        JOIN team_members tm ON tm.team_id = g.team_id AND tm.user_id = p_user
        JOIN organization_members om ON om.org_id = tm.org_id AND om.user_id = tm.user_id AND om.status = 'active'
       WHERE g.project_id = p.id
    ) r
   WHERE p.id = p_project AND p.deleted_at IS NULL AND o.deleted_at IS NULL
   ORDER BY project_role_rank(r.role) DESC
   LIMIT 1
$$;

-- The caller's role: the same rule, for the signed-in user.
CREATE OR REPLACE FUNCTION app_project_role(p_project uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT project_role_of(p_project, app_user_id())
$$;

ALTER TABLE team_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_members FORCE ROW LEVEL SECURITY;
ALTER TABLE project_team_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_team_grants FORCE ROW LEVEL SECURITY;
-- Teams and their members are visible across the organization; only owners and admins change them.
CREATE POLICY teams_insert ON teams FOR INSERT TO devsync_app WITH CHECK (app_org_role(org_id) IN ('OWNER', 'ADMIN'));
CREATE POLICY teams_update ON teams FOR UPDATE TO devsync_app USING (app_org_role(org_id) IN ('OWNER', 'ADMIN')) WITH CHECK (app_org_role(org_id) IN ('OWNER', 'ADMIN'));
CREATE POLICY teams_delete ON teams FOR DELETE TO devsync_app USING (app_org_role(org_id) IN ('OWNER', 'ADMIN'));
CREATE POLICY tm_select ON team_members FOR SELECT TO devsync_app USING (app_org_role(org_id) IS NOT NULL);
CREATE POLICY tm_insert ON team_members FOR INSERT TO devsync_app WITH CHECK (app_org_role(org_id) IN ('OWNER', 'ADMIN'));
CREATE POLICY tm_delete ON team_members FOR DELETE TO devsync_app USING (app_org_role(org_id) IN ('OWNER', 'ADMIN') OR user_id = app_user_id());
-- A project's team grants: seen by its members, changed by its owners and admins (never above their own role).
CREATE POLICY ptg_select ON project_team_grants FOR SELECT TO devsync_app USING (app_project_role(project_id) IS NOT NULL);
CREATE POLICY ptg_insert ON project_team_grants FOR INSERT TO devsync_app
  WITH CHECK (app_project_role(project_id) IN ('OWNER', 'ADMIN') AND project_role_rank(role) <= project_role_rank(app_project_role(project_id)));
CREATE POLICY ptg_update ON project_team_grants FOR UPDATE TO devsync_app
  USING (app_project_role(project_id) IN ('OWNER', 'ADMIN') AND project_role_rank(role) <= project_role_rank(app_project_role(project_id)))
  WITH CHECK (app_project_role(project_id) IN ('OWNER', 'ADMIN') AND project_role_rank(role) <= project_role_rank(app_project_role(project_id)));
CREATE POLICY ptg_delete ON project_team_grants FOR DELETE TO devsync_app
  USING (app_project_role(project_id) IN ('OWNER', 'ADMIN') AND project_role_rank(role) <= project_role_rank(app_project_role(project_id)));
GRANT SELECT, INSERT, DELETE ON team_members TO devsync_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON project_team_grants TO devsync_app;

/**
 * The project grants a team carries, with the role the caller holds on each project (null: none). Adding someone to a
 * team gives them these roles, so the cloud refuses it unless the caller could grant each one directly.
 */
CREATE FUNCTION app_team_grants(p_team uuid) RETURNS TABLE (project_id uuid, role text, my_role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT g.project_id, g.role, app_project_role(g.project_id)
    FROM project_team_grants g JOIN teams t ON t.id = g.team_id
   WHERE g.team_id = p_team AND app_org_role(t.org_id) IS NOT NULL
$$;
REVOKE ALL ON FUNCTION app_team_grants(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_team_grants(uuid), project_role_rank(text) TO devsync_app;
`,
  },
  {
    // Phase 10: sign-in with GitHub and Google (OAuth 2.0 authorization code + PKCE).
    id: '0006_oauth',
    up: `
-- Accounts created through a provider have no password until they set one (password reset).
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE oauth_accounts ADD COLUMN email text;
ALTER TABLE oauth_accounts ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX oauth_accounts_user_provider ON oauth_accounts(user_id, provider);

-- One row per sign-in started, so any instance can finish it. Only hashes of the state and the browser binding are
-- kept; the PKCE verifier is needed in clear to redeem the code and lives ten minutes.
CREATE TABLE oauth_states (
  state_hash    text PRIMARY KEY,
  provider      text NOT NULL,
  browser_hash  text NOT NULL,
  verifier      text NOT NULL,
  next_path     text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz
);
CREATE INDEX oauth_states_expires ON oauth_states(expires_at);
GRANT SELECT, INSERT, UPDATE ON oauth_states TO devsync_app;
`,
  },
  {
    // Phase 10: organization recovery keys (§13.4). Only the public half is here; every project key epoch is wrapped
    // for it by member devices, so an org owner holding the written-down private key can recover after losing every
    // device. The cloud can't read any of it.
    id: '0007_recovery',
    up: `
CREATE TABLE org_recovery_keys (
  id                uuid PRIMARY KEY,
  org_id            uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  public_key        text NOT NULL,
  signature         text NOT NULL,
  signed_by_device  uuid NOT NULL REFERENCES devices(id),
  created_by        uuid NOT NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  retired_at        timestamptz
);
-- One current key per organization; replaced keys stay so their grants can still be used.
CREATE UNIQUE INDEX org_recovery_keys_current ON org_recovery_keys(org_id) WHERE retired_at IS NULL;

CREATE TABLE project_recovery_grants (
  org_id                uuid NOT NULL,
  project_id            uuid NOT NULL,
  epoch                 int NOT NULL,
  recovery_key_id       uuid NOT NULL REFERENCES org_recovery_keys(id) ON DELETE CASCADE,
  ephemeral_public_key  text NOT NULL,
  box                   text NOT NULL,
  sig                   text NOT NULL,
  wrapped_by_device     uuid NOT NULL REFERENCES devices(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, epoch, recovery_key_id, wrapped_by_device),
  FOREIGN KEY (org_id, project_id) REFERENCES projects(org_id, id) ON DELETE CASCADE
);
CREATE TRIGGER recovery_grants_append_only BEFORE UPDATE ON project_recovery_grants FOR EACH ROW EXECUTE FUNCTION forbid_change('recovery grant');

ALTER TABLE org_recovery_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_recovery_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE project_recovery_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_recovery_grants FORCE ROW LEVEL SECURITY;
-- The public key is no secret: every member's devices need it. Only org owners set or replace it.
CREATE POLICY ork_select ON org_recovery_keys FOR SELECT TO devsync_app USING (app_org_role(org_id) IS NOT NULL);
CREATE POLICY ork_insert ON org_recovery_keys FOR INSERT TO devsync_app WITH CHECK (app_org_role(org_id) = 'OWNER' AND created_by = app_user_id());
CREATE POLICY ork_update ON org_recovery_keys FOR UPDATE TO devsync_app USING (app_org_role(org_id) = 'OWNER') WITH CHECK (app_org_role(org_id) = 'OWNER');
CREATE POLICY prg_select ON project_recovery_grants FOR SELECT TO devsync_app USING (app_project_role(project_id) IS NOT NULL);
CREATE POLICY prg_insert ON project_recovery_grants FOR INSERT TO devsync_app WITH CHECK (app_project_role(project_id) IS NOT NULL);
GRANT SELECT, INSERT, UPDATE ON org_recovery_keys TO devsync_app;
GRANT SELECT, INSERT ON project_recovery_grants TO devsync_app;
`,
  },
  {
    // Hosted PostgreSQL (Neon, Supabase, RDS): the owner role can create devsync_app but, from PostgreSQL 16, isn't
    // allowed to SET ROLE to it until it is granted membership. Granting it here makes every request's SET LOCAL ROLE
    // work without a superuser step. Harmless where the grant already exists or isn't needed.
    id: '0008_app_role_membership',
    up: `
DO $$ BEGIN
  EXECUTE format('GRANT devsync_app TO %I', current_user);
EXCEPTION WHEN others THEN
  RAISE NOTICE 'could not grant devsync_app to %: %', current_user, SQLERRM;
END $$;
`,
  },
];

/** Apply pending migrations as the schema owner, each in its own transaction. Returns the ids applied. */
export async function migrateCloud(db: SqlDatabase): Promise<string[]> {
  await db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await db.query<{ id: string }>('SELECT id FROM schema_migrations')).map((r) => r.id));
  const ran: string[] = [];
  for (const m of CLOUD_MIGRATIONS) {
    if (done.has(m.id)) continue;
    await db.transaction(async (tx) => {
      await tx.exec(m.up);
      await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
    });
    ran.push(m.id);
  }
  return ran;
}
