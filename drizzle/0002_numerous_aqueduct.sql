ALTER TABLE "jobs" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "jobs" SET "attempts" = 1 WHERE "status" = 'running';
