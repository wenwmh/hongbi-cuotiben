-- Shared fallback fence when a Redis provider cooldown write fails.
CREATE TABLE provider_cooldown (id text PRIMARY KEY, until_ms bigint NOT NULL CHECK (until_ms >= 0));
