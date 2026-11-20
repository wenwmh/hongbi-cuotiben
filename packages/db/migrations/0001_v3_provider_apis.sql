ALTER TABLE providers DROP CONSTRAINT IF EXISTS providers_api_check;
ALTER TABLE providers ADD CONSTRAINT providers_api_check
  CHECK (api IN ('openai-completions','openai-responses','anthropic-messages','google-generative-ai'));
