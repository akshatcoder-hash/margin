ALTER TABLE "docs_page" ADD COLUMN "published_at" timestamp;--> statement-breakpoint
UPDATE "docs_page" SET "published_at" = "last_modified";--> statement-breakpoint
ALTER TABLE "docs_page" ALTER COLUMN "published_at" SET NOT NULL;
