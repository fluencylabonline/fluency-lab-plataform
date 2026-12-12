import {
  pgTable, uuid, varchar, timestamp, integer, pgEnum, jsonb, text, index
} from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { usersTable } from "../user/user.schema";
import { slotInstances } from "../scheduling/scheduling.schema";

export const payoutStatusEnum = pgEnum("payout_status", ["pending", "completed", "failed"]);

// "abacatepay" = PIX enviado pela plataforma; "manual" = pago fora da plataforma e só registrado aqui.
export type PayoutMethod = "abacatepay" | "manual";

export const payoutsTable = pgTable("payouts", {
  id: uuid("id").primaryKey().defaultRandom(),
  teacherId: text("teacher_id").notNull().references(() => usersTable.id),
  amount: integer("amount").notNull(), // em centavos
  month: integer("month").notNull(),
  year: integer("year").notNull(),
  status: payoutStatusEnum("status").default("pending").notNull(),
  method: varchar("method", { length: 20 }).$type<PayoutMethod>().default("abacatepay").notNull(),
  // Quando o dinheiro saiu. Repasses antigos: igual a createdAt (backfill na migração manual).
  paidAt: timestamp("paid_at"),

  // Marcação manual (method = "manual")
  markedById: text("marked_by_id").references(() => usersTable.id),
  markedByName: text("marked_by_name"),
  manualNote: text("manual_note"),
  
  // AbacatePay Details
  abacatePayoutId: varchar("abacate_payout_id", { length: 255 }),
  // Nulos em repasse manual de professor sem chave PIX cadastrada.
  pixKey: varchar("pix_key", { length: 255 }),
  pixKeyType: varchar("pix_key_type", { length: 50 }),
  externalId: varchar("external_id", { length: 255 }).notNull().unique(),
  
  description: varchar("description", { length: 255 }),
  receiptUrl: text("receipt_url"),
  invoiceUrl: text("invoice_url"),
  metadata: jsonb("metadata").$type<{
    classIds: string[];
    teacherName: string;
    emailSent: boolean;
    // Soma das aulas quando o valor pago manualmente foi diferente dela.
    expectedAmount?: number;
  }>(),
  
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const payoutAuditLogs = pgTable("payout_audit_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  payoutId: uuid("payout_id").notNull(),
  teacherId: text("teacher_id").notNull(),
  actorId: text("actor_id").notNull(),
  actorName: text("actor_name").notNull(),
  action: text("action").$type<"manual_mark" | "manual_undo">().notNull(),
  amount: integer("amount"),
  classIds: jsonb("class_ids").$type<string[]>(),
  reason: text("reason"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("payout_audit_logs_payout_idx").on(t.payoutId),
  index("payout_audit_logs_teacher_idx").on(t.teacherId),
]);

export const payoutsRelations = relations(payoutsTable, ({ one, many }) => ({
  teacher: one(usersTable, {
    fields: [payoutsTable.teacherId],
    references: [usersTable.id],
  }),
  classes: many(slotInstances),
}));
