"use server";

import { protectedAction, permissionAction } from "@/lib/safe-action";
import { z } from "zod";
import { payoutService } from "./payout.service";
import { refresh } from "next/cache";
import { checkUserHasPassword, verifySudoMode } from "@/lib/auth-server";
import { db } from "@/lib/db";
import { eq } from "drizzle-orm";
import { payoutsTable } from "./payout.schema";

const monthSchema = z.number().int().min(0).max(11);
const yearSchema = z.number().int().min(2020).max(2100);

export const checkCurrentSudoRequirementAction = protectedAction
  .schema(z.void())
  .metadata({ name: "checkCurrentSudoRequirementAction" })
  .action(async ({ ctx }) => {
    try {
      const hasPassword = await checkUserHasPassword(ctx.user.id);
      return { success: true, hasPassword };
    } catch {
      return { success: false, hasPassword: true }; // Fallback para segurança
    }
  });

// payment.manage = só admin (class.update.any também é do manager e não deve disparar PIX).
export const processTeacherPayoutAction = permissionAction("payment.manage")
  .schema(z.object({
    teacherId: z.string(),
    month: monthSchema,
    year: yearSchema,
    password: z.string().optional(),
  }))
  .metadata({ name: "processTeacherPayoutAction" })
  .action(async ({ parsedInput, ctx }) => {
    try {
      // 1. Verify sudo (Password if needed, automatic if Google)
      const isValid = await verifySudoMode(ctx.user.id, ctx.user.email!, parsedInput.password);
      if (!isValid) {
        throw new Error("Verificação de identidade falhou ou senha incorreta.");
      }

      const payout = await payoutService.processPayout(
        parsedInput.teacherId,
        parsedInput.month,
        parsedInput.year
      );

      refresh();
      return { success: true, data: payout };
    } catch (error) {
      console.error("[processTeacherPayoutAction] Error:", error);
      return { success: false, error: (error as Error).message };
    }
  });

export const markPayoutPaidManuallyAction = permissionAction("payment.manage")
  .schema(z.object({
    teacherId: z.string(),
    month: monthSchema,
    year: yearSchema,
    paidAt: z.coerce.date(),
    amount: z.number().int().positive().optional(),
    note: z.string().max(500).optional(),
    notifyTeacher: z.boolean().default(false),
    password: z.string().optional(),
  }))
  .metadata({ name: "markPayoutPaidManuallyAction" })
  .action(async ({ parsedInput, ctx }) => {
    try {
      const isValid = await verifySudoMode(ctx.user.id, ctx.user.email!, parsedInput.password);
      if (!isValid) {
        throw new Error("Verificação de identidade falhou ou senha incorreta.");
      }

      const payout = await payoutService.markPaidManually({
        teacherId: parsedInput.teacherId,
        month: parsedInput.month,
        year: parsedInput.year,
        paidAt: parsedInput.paidAt,
        amount: parsedInput.amount,
        note: parsedInput.note,
        notifyTeacher: parsedInput.notifyTeacher,
        actor: { id: ctx.user.id, name: ctx.user.name || ctx.user.email || "Admin" },
      });

      refresh();
      return { success: true, data: payout };
    } catch (error) {
      console.error("[markPayoutPaidManuallyAction] Error:", error);
      return { success: false, error: (error as Error).message };
    }
  });

export const undoManualPayoutAction = permissionAction("payment.manage")
  .schema(z.object({
    payoutId: z.string().uuid(),
    reason: z.string().trim().min(3, "Informe o motivo.").max(500),
    password: z.string().optional(),
  }))
  .metadata({ name: "undoManualPayoutAction" })
  .action(async ({ parsedInput, ctx }) => {
    try {
      const isValid = await verifySudoMode(ctx.user.id, ctx.user.email!, parsedInput.password);
      if (!isValid) {
        throw new Error("Verificação de identidade falhou ou senha incorreta.");
      }

      const result = await payoutService.undoManualPayout({
        payoutId: parsedInput.payoutId,
        reason: parsedInput.reason,
        actor: { id: ctx.user.id, name: ctx.user.name || ctx.user.email || "Admin" },
      });

      refresh();
      return { success: true, data: result };
    } catch (error) {
      console.error("[undoManualPayoutAction] Error:", error);
      return { success: false, error: (error as Error).message };
    }
  });

export const getTeacherUnpaidClassesAction = protectedAction
  .schema(z.object({
    teacherId: z.string(),
    month: monthSchema,
    year: yearSchema,
  }))
  .metadata({ name: "getTeacherUnpaidClassesAction" })
  .action(async ({ parsedInput, ctx }) => {
    try {
      // Security: Only the teacher themselves or an admin/manager can see unpaid classes
      if (ctx.user.role !== "admin" && ctx.user.role !== "manager" && ctx.user.id !== parsedInput.teacherId) {
        throw new Error("Acesso negado.");
      }

      const classes = await payoutService.getTeacherUnpaidClasses(
        parsedInput.teacherId,
        parsedInput.month,
        parsedInput.year
      );

      return { success: true, data: classes };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

export const resendTeacherPayoutEmailAction = protectedAction
  .schema(z.object({
    payoutId: z.string().uuid(),
  }))
  .metadata({ name: "resendTeacherPayoutEmailAction" })
  .action(async ({ parsedInput, ctx }) => {
    try {
      const payout = await db.query.payoutsTable.findFirst({
        where: eq(payoutsTable.id, parsedInput.payoutId),
      });

      if (!payout) {
        throw new Error("Pagamento não encontrado.");
      }

      // Security check: Only the teacher themselves or admin/manager can trigger resend
      if (ctx.user.role !== "admin" && ctx.user.role !== "manager" && ctx.user.id !== payout.teacherId) {
        throw new Error("Acesso negado.");
      }

      await payoutService.resendPayoutEmail(parsedInput.payoutId);

      return { success: true };
    } catch (error) {
      console.error("[resendTeacherPayoutEmailAction] Error:", error);
      return { success: false, error: (error as Error).message };
    }
  });

export const getTeacherProjectionsAction = protectedAction
  .schema(z.object({
    teacherId: z.string(),
    month: z.number().int().min(-1).max(11), // -1 = ano inteiro
    year: yearSchema,
  }))
  .metadata({ name: "getTeacherProjectionsAction" })
  .action(async ({ parsedInput, ctx }) => {
    try {
      // Security check: Only the teacher themselves or admin/manager can view projections
      if (ctx.user.role !== "admin" && ctx.user.role !== "manager" && ctx.user.id !== parsedInput.teacherId) {
        throw new Error("Acesso negado.");
      }

      const projections = await payoutService.getEarningsProjections(
        parsedInput.teacherId,
        parsedInput.month,
        parsedInput.year
      );

      return { success: true, data: projections };
    } catch (error) {
      console.error("[getTeacherProjectionsAction] Error:", error);
      return { success: false, error: (error as Error).message };
    }
  });

export const getTeacherPayoutHistoryAction = protectedAction
  .schema(z.object({
    teacherId: z.string(),
  }))
  .metadata({ name: "getTeacherPayoutHistoryAction" })
  .action(async ({ parsedInput, ctx }) => {
    try {
      if (ctx.user.role !== "admin" && ctx.user.role !== "manager" && ctx.user.id !== parsedInput.teacherId) {
        throw new Error("Acesso negado.");
      }

      const isStaff = ctx.user.role === "admin" || ctx.user.role === "manager";
      const history = await payoutService.getTeacherPayoutHistory(parsedInput.teacherId, { includeInternal: isStaff });
      return { success: true, data: history };
    } catch (error) {
      console.error("[getTeacherPayoutHistoryAction] Error:", error);
      return { success: false, error: (error as Error).message };
    }
  });

export const updatePayoutReceiptAction = permissionAction("class.update.any")
  .schema(z.object({
    payoutId: z.string().uuid(),
    receiptUrl: z.string().url(),
  }))
  .metadata({ name: "updatePayoutReceiptAction" })
  .action(async ({ parsedInput }) => {
    try {
      const payout = await payoutService.updatePayoutReceipt(parsedInput.payoutId, parsedInput.receiptUrl);
      refresh();
      return { success: true, data: payout };
    } catch (error) {
      console.error("[updatePayoutReceiptAction] Error:", error);
      return { success: false, error: (error as Error).message };
    }
  });

export const updatePayoutInvoiceAction = protectedAction
  .schema(z.object({
    payoutId: z.string().uuid(),
    invoiceUrl: z.string().url(),
  }))
  .metadata({ name: "updatePayoutInvoiceAction" })
  .action(async ({ parsedInput, ctx }) => {
    try {
      const payout = await db.query.payoutsTable.findFirst({
        where: eq(payoutsTable.id, parsedInput.payoutId),
      });

      if (!payout) {
        throw new Error("Pagamento não encontrado.");
      }

      if (ctx.user.role !== "admin" && ctx.user.role !== "manager" && ctx.user.id !== payout.teacherId) {
        throw new Error("Acesso negado.");
      }

      const updatedPayout = await payoutService.updatePayoutInvoice(parsedInput.payoutId, parsedInput.invoiceUrl);
      refresh();
      return { success: true, data: updatedPayout };
    } catch (error) {
      console.error("[updatePayoutInvoiceAction] Error:", error);
      return { success: false, error: (error as Error).message };
    }
  });
