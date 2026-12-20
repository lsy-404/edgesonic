-- Usernames are lowercase. Child rows are rewritten in the same transaction, so foreign keys are checked at commit.
PRAGMA defer_foreign_keys = on;

UPDATE users SET username = lower(username) WHERE username <> lower(username);
UPDATE sessions SET username = lower(username) WHERE username <> lower(username);
UPDATE subsonic_credentials SET username = lower(username) WHERE username <> lower(username);
UPDATE guest_tokens SET created_by = lower(created_by) WHERE created_by <> lower(created_by);
UPDATE playlists SET owner = lower(owner) WHERE owner <> lower(owner);
UPDATE smart_playlists SET owner = lower(owner) WHERE owner <> lower(owner);
UPDATE bookmarks SET user_id = lower(user_id) WHERE user_id <> lower(user_id);
UPDATE play_queues SET user_id = lower(user_id) WHERE user_id <> lower(user_id);
UPDATE scrape_jobs SET user_id = lower(user_id) WHERE user_id <> lower(user_id);
UPDATE shares SET user_id = lower(user_id) WHERE user_id <> lower(user_id);
UPDATE annotations SET user_id = lower(user_id) WHERE user_id <> lower(user_id);
UPDATE internet_radio_stations SET created_by = lower(created_by) WHERE created_by <> lower(created_by);
UPDATE work_queue SET claimed_by = lower(claimed_by) WHERE claimed_by <> lower(claimed_by);
UPDATE api_keys SET username = lower(username) WHERE username <> lower(username);
UPDATE rate_limits SET username = lower(username) WHERE username <> lower(username);
UPDATE now_playing SET username = lower(username) WHERE username <> lower(username);
UPDATE user_settings SET username = lower(username) WHERE username <> lower(username);
UPDATE invite_redemptions SET username = lower(username) WHERE username <> lower(username);
UPDATE email_tokens SET username = lower(username) WHERE username <> lower(username);
UPDATE user_messages SET username = lower(username) WHERE username <> lower(username);
UPDATE oidc_identities SET username = lower(username) WHERE username <> lower(username);
UPDATE listening_history_settings SET username = lower(username) WHERE username <> lower(username);
UPDATE listening_history_events SET username = lower(username) WHERE username <> lower(username);
UPDATE offline_owners SET username = lower(username) WHERE username <> lower(username);
