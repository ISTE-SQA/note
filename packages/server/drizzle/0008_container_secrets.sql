-- Credentials belonging to a configured container (ADR 0010), and the platform's own copy of a
-- plugin's service token so that it can call the plugin back.
--
-- `container_secret` is the only table in this schema whose values are encrypted rather than hashed:
-- a mailbox password has to be presented to an IMAP server, so it has to come back out.
CREATE TABLE "container_secret" (
	"container_id" uuid NOT NULL,
	"name" text NOT NULL,
	"plugin_id" text NOT NULL,
	"nonce" "bytea" NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "container_secret_container_id_name_pk" PRIMARY KEY("container_id","name")
);
--> statement-breakpoint
ALTER TABLE "plugin" ADD COLUMN "service_token_nonce" "bytea";--> statement-breakpoint
ALTER TABLE "plugin" ADD COLUMN "service_token_cipher" "bytea";--> statement-breakpoint
ALTER TABLE "container_secret" ADD CONSTRAINT "container_secret_container_id_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;
