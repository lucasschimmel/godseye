-- Billing modes per provider: a profile pays through an API key (metered, existing profiles) or the
-- owner's subscription plan (OpenAI only). Each task freezes the billing mode it was admitted under;
-- subscription tasks freeze no price.
ALTER TABLE agent_profiles ADD COLUMN billing text NOT NULL DEFAULT 'api'
 CHECK(billing IN('api','subscription'));
ALTER TABLE agent_profiles ADD CONSTRAINT agent_profiles_subscription_provider
 CHECK(billing = 'api' OR provider = 'openai');
ALTER TABLE agent_tasks ADD COLUMN billing text NOT NULL DEFAULT 'api'
 CHECK(billing IN('api','subscription'));
