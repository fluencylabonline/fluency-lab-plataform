-- Repasse a professor marcado como pago manualmente (pagamento feito fora da plataforma,
-- por exemplo PIX de outra conta). Cria um repasse "completed" com method = 'manual',
-- vinculado às aulas do mês, sem passar pelo AbacatePay.
--
-- Fora do journal do drizzle (o snapshot está divergente do schema). Idempotente.
-- Rodar ANTES do deploy, porque o código novo lê estas colunas:
--   psql "$DATABASE_URL" -f drizzle/manual/2026-12-11_payouts_manual.sql

ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "method" varchar(20) NOT NULL DEFAULT 'abacatepay';
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "paid_at" timestamp;
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "marked_by_id" text REFERENCES "users"("id");
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "marked_by_name" text;
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "manual_note" text;
ALTER TABLE "payouts" ALTER COLUMN "pix_key" DROP NOT NULL;
ALTER TABLE "payouts" ALTER COLUMN "pix_key_type" DROP NOT NULL;

-- Repasses já pagos ganham a data de pagamento igual à de criação (é o que a tela mostrava).
UPDATE "payouts" SET "paid_at" = "created_at" WHERE "status" = 'completed' AND "paid_at" IS NULL;

CREATE TABLE IF NOT EXISTS "payout_audit_logs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "payout_id" uuid NOT NULL,
  "teacher_id" text NOT NULL,
  "actor_id" text NOT NULL,
  "actor_name" text NOT NULL,
  "action" text NOT NULL, -- 'manual_mark' | 'manual_undo'
  "amount" integer,
  "class_ids" jsonb,
  "reason" text,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "payout_audit_logs_payout_idx" ON "payout_audit_logs" ("payout_id");
CREATE INDEX IF NOT EXISTS "payout_audit_logs_teacher_idx" ON "payout_audit_logs" ("teacher_id");
