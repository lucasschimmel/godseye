-- Conversation-first Hermes (ADR-028). A profile is either created by the owner (`owner`, every
-- existing row) or resolved by the server when a conversation picks its model (`conversation`).
-- A profile serves one environment, or the whole platform through a binding explicitly marked
-- `platform` (read-only concierge, anchored to that binding's environment for plans and audit).
ALTER TABLE agent_profiles ADD COLUMN origin text NOT NULL DEFAULT 'owner'
 CHECK(origin IN('owner','conversation'));
ALTER TABLE agent_profiles ADD COLUMN scope text NOT NULL DEFAULT 'environment'
 CHECK(scope IN('environment','platform'));
-- A platform profile never carries a tool policy.
ALTER TABLE agent_profiles ADD CONSTRAINT agent_profiles_platform_no_tools
 CHECK(scope = 'environment' OR tool_policy IS NULL);
-- One profile per scope, role and model choice (was: per scope and role).
ALTER TABLE agent_profiles DROP CONSTRAINT agent_profile_scope_role;
ALTER TABLE agent_profiles ADD CONSTRAINT agent_profile_scope_model
 UNIQUE(project_id,environment_id,role,scope,provider,billing,model);
