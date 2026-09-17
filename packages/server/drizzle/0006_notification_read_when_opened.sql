-- Whether a notification is read by opening what it is about. Set by the workflow's notify step:
-- a chat message is, a calendar reminder is not. Every existing row keeps the old behaviour.
ALTER TABLE "notification" ADD COLUMN "read_when_opened" boolean DEFAULT false NOT NULL;