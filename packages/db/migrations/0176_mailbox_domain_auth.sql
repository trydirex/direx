-- What DNS last said about the domain each Mailbox sends from, so a deployment that requires SPF,
-- DKIM and DMARC for cold mail can hold it without a lookup at every check. Empty until first read.
ALTER TABLE "credentials" ADD COLUMN "domain_authenticated" boolean;--> statement-breakpoint
ALTER TABLE "credentials" ADD COLUMN "domain_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_domain_check" CHECK (("credentials"."domain_authenticated" is null) = ("credentials"."domain_checked_at" is null));
