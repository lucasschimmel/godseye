-- Multi-provider Hermes models (ADR-026): each profile names its provider (existing profiles read as
-- OpenAI), and each task freezes the reviewed price it was admitted under for the broker reservation.
ALTER TABLE agent_profiles ADD COLUMN provider text NOT NULL DEFAULT 'openai'
 CHECK(provider IN('openai','anthropic','gemini','mistral','openrouter'));
ALTER TABLE agent_tasks ADD COLUMN price jsonb;
