-- ADR 0053: a notification's source is the workflow that sent it, and nothing else emits. A mute on
-- `shell` or on a plugin id can never match anything again, and the settings dialog no longer shows
-- one, so it would sit in the table unreachable. Notifications themselves are kept as they are.
DELETE FROM "notification_mute" WHERE "source" NOT LIKE 'workflow:%';
