-- A service token may now lapse (`PLUGIN_SERVICE_TOKEN_TTL_DAYS`). Null means never, so every token
-- already issued keeps working exactly as it did — the setting defaults to 0, and only an operator
-- who turns it on starts minting tokens with an end.
ALTER TABLE "plugin" ADD COLUMN "service_token_expires_at" timestamp with time zone;
