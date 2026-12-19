-- Rotating the identity key (issue #90): every value sealed under it is opened with the old key and sealed again with the
-- new one, in one transaction at start-up. The identity lookup tables show a transaction only the rows its settings name
-- (migration 0005), so each gains one exception, `app.key_rotation = 'all'`, which the rotation alone sets, inside that
-- transaction only. Tenant tables need none: the rotation reads them organisation by organisation.
DROP POLICY "identity_sessions_lookup" ON "identity_sessions";
--> statement-breakpoint
CREATE POLICY "identity_sessions_lookup" ON "identity_sessions" USING ("key" = current_setting('app.session_key', true) OR "user_id" = current_setting('app.user_id', true) OR "expires_at" <= NULLIF(current_setting('app.identity_sweep', true), '')::bigint OR "last_seen_at" + "idle_ms" <= NULLIF(current_setting('app.identity_sweep', true), '')::bigint OR current_setting('app.key_rotation', true) = 'all') WITH CHECK ("key" = current_setting('app.session_key', true) OR current_setting('app.key_rotation', true) = 'all');
--> statement-breakpoint
DROP POLICY "identity_sign_in_attempts_lookup" ON "identity_sign_in_attempts";
--> statement-breakpoint
CREATE POLICY "identity_sign_in_attempts_lookup" ON "identity_sign_in_attempts" USING ("key" = current_setting('app.attempt_key', true) OR "expires_at" <= NULLIF(current_setting('app.identity_sweep', true), '')::bigint OR current_setting('app.identity_attempts', true) = 'count' OR current_setting('app.key_rotation', true) = 'all') WITH CHECK ("key" = current_setting('app.attempt_key', true) OR current_setting('app.key_rotation', true) = 'all');
--> statement-breakpoint
DROP POLICY "oauth_artifacts_lookup" ON "oauth_artifacts";
--> statement-breakpoint
CREATE POLICY "oauth_artifacts_lookup" ON "oauth_artifacts" USING ("id" = current_setting('app.oauth_key', true) OR "grant_id" = current_setting('app.oauth_grant', true) OR "uid" = current_setting('app.oauth_uid', true) OR "user_code" = current_setting('app.oauth_user_code', true) OR "expires_at" <= NULLIF(current_setting('app.oauth_sweep', true), '')::bigint OR current_setting('app.key_rotation', true) = 'all') WITH CHECK ("id" = current_setting('app.oauth_key', true) OR current_setting('app.key_rotation', true) = 'all');
