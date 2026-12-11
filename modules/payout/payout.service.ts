import "server-only";
import { payoutRepository } from "./payout.repository";
import { userService } from "@/modules/user/user.service";
import { decrypt } from "@/lib/cryptography";
import { sendPix } from "@/lib/abacate-pay";
import { PixProviderRejectedError } from "@/lib/payment-errors";
import { createHash } from "crypto";
import { resend } from "@/lib/resend";
import TeacherPayoutEmail from "../communication/templates/TeacherPayoutEmail";
import { db } from "@/lib/db";
import { eq } from "drizzle-orm";
import { payoutsTable } from "./payout.schema";
import { env } from "@/env/server";

export const payoutService = {
  async getTeacherUnpaidClasses(teacherId: string, month: number, year: number) {
    const start = new Date(year, month, 1);
    const end = new Date(year, month + 1, 0, 23, 59, 59);
    return payoutRepository.findUnpaidClassesByTeacher(teacherId, start, end);
  },

  async processPayout(teacherId: string, month: number, year: number) {
    const teacher = await userService.getUserById(teacherId);
    if (!teacher || !teacher.pixKey || !teacher.pixType) {
      throw new Error("Professor não encontrado ou sem chave PIX configurada.");
    }

    const start = new Date(year, month, 1);
    const end = new Date(year, month + 1, 0, 23, 59, 59);
    const description = `Pagamento FluencyLab - ${month + 1}/${year}`;
    const pixKey = teacher.pixKey;
    const pixKeyType = teacher.pixType;

    // 1. Reserva atômica: payout "pending" + aulas vinculadas ANTES do dinheiro sair.
    const { payout: reserved, classes } = await payoutRepository.reservePayout(
      teacherId, month, year, start, end,
      (unpaid) => {
        if (unpaid.length === 0) {
          throw new Error("Não há aulas pendentes de pagamento para este período.");
        }
        const amount = unpaid.reduce((sum, cls) => sum + (cls.teacherHourlyRate ?? teacher.teacherHourlyRate), 0);
        if (amount < 350) {
          throw new Error("O valor mínimo para saque é R$ 3,50.");
        }
        // Determinístico: o mesmo conjunto de aulas gera sempre o mesmo externalId (coluna unique).
        const classIds = unpaid.map((c) => c.id).sort();
        const hash = createHash("sha256").update(classIds.join(",")).digest("hex").slice(0, 16);
        return {
          teacherId,
          amount,
          month,
          year,
          pixKey,
          pixKeyType,
          externalId: `payout-${teacherId}-${year}-${month + 1}-${hash}`,
          description,
          metadata: { classIds, teacherName: teacher.name, emailSent: false },
        };
      }
    );
    const totalAmount = reserved.amount;

    const decryptedPixKey = pixKey.includes(":") ? decrypt(pixKey) : pixKey;

    // 2. Envia o PIX
    let abacateResponse: Awaited<ReturnType<typeof sendPix>>;
    try {
      abacateResponse = await sendPix({
        amount: totalAmount,
        pixKey: decryptedPixKey,
        pixKeyType,
        externalId: reserved.externalId,
        description,
      });
    } catch (err) {
      if (err instanceof PixProviderRejectedError) {
        // Recusa explícita: nada foi enviado, libera as aulas para nova tentativa.
        await payoutRepository.updatePayout(reserved.id, { status: "failed" });
        await payoutRepository.releasePayoutClasses(reserved.id);
        throw err;
      }
      // Rede/timeout: não sabemos se o PIX saiu. Mantém "pending" e as aulas vinculadas
      // para impedir um segundo pagamento; precisa de conferência manual no AbacatePay.
      console.error("[payoutService] PIX send outcome unknown, payout left pending:", reserved.id, err);
      throw new Error("Não foi possível confirmar o envio do PIX. O repasse ficou pendente; confira no AbacatePay antes de tentar de novo.");
    }

    // 3. Finaliza o registro
    const payout = await payoutRepository.updatePayout(reserved.id, {
      status: "completed",
      abacatePayoutId: abacateResponse.id,
      paidAt: new Date(),
    });

    // Record gateway transfer fee in the finance ledger as an expense
    try {
      const { financeService } = await import("../finance/finance.service");
      const description = `Taxa de transferência: Repasse ${teacher.name} (${month + 1}/${year})`;

      await financeService.createTransaction(null, {
        type: "expense",
        amount: env.ABACATEPAY_PAYOUT_FEE_CENTS || 80,
        currency: "BRL",
        date: new Date(),
        description,
        category: "Taxa do Gateway",
        method: "pix",
        deductible: true,
        status: "paid",
      });
      console.log(`[payoutService] Gateway payout fee transaction created: ${env.ABACATEPAY_PAYOUT_FEE_CENTS || 80} cents`);
    } catch (err) {
      console.error("[payoutService] Failed to create gateway fee transaction for payout:", err);
    }

    // 4. Send Email Report
    try {
      await resend.emails.send({
        from: "FluencyLab <financeiro@fluencylab.me>",
        to: teacher.email,
        subject: `Seu pagamento de ${month + 1}/${year} foi processado!`,
        react: TeacherPayoutEmail({
          teacherName: teacher.name,
          month: month + 1,
          year,
          amount: totalAmount,
          classes: classes.map(c => ({
            date: c.startAt,
            studentName: c.student?.name || "N/A",
            rate: c.teacherHourlyRate ?? teacher.teacherHourlyRate,
            status: c.status
          }))
        }),
      });

      await payoutRepository.updatePayout(payout.id, {
        metadata: { ...payout.metadata!, emailSent: true }
      });
    } catch (emailError) {
      console.error("[payoutService] Failed to send report email:", emailError);
      // We don't throw here because the payment was already processed
    }

    return payout;
  },

  /**
   * Registra como pago um repasse feito FORA da plataforma (ex.: PIX de outra conta).
   * Não envia PIX nem lança taxa do gateway. Vincula as aulas pendentes do mês com a mesma
   * trava do fluxo automático, então o "Processar Pagamento" deixa de enxergá-las.
   */
  async markPaidManually(input: {
    teacherId: string;
    month: number;
    year: number;
    paidAt: Date;
    amount?: number;
    note?: string;
    notifyTeacher: boolean;
    actor: { id: string; name: string };
  }) {
    const { teacherId, month, year, paidAt, actor } = input;
    if (paidAt.getTime() > Date.now() + 5 * 60 * 1000) {
      throw new Error("A data do pagamento não pode estar no futuro.");
    }
    const monthStart = new Date(year, month, 1);
    if (monthStart.getTime() > Date.now()) {
      throw new Error("Não dá para registrar pagamento de um mês que ainda não começou.");
    }

    const teacher = await userService.getUserById(teacherId);
    if (!teacher) {
      throw new Error("Professor não encontrado.");
    }

    const start = monthStart;
    const end = new Date(year, month + 1, 0, 23, 59, 59);
    const note = input.note?.trim() || null;

    const { payout, classes } = await payoutRepository.reservePayout(
      teacherId, month, year, start, end,
      (unpaid) => {
        if (unpaid.length === 0) {
          throw new Error("Não há aulas pendentes de pagamento para este período.");
        }
        const expectedAmount = unpaid.reduce((sum, cls) => sum + (cls.teacherHourlyRate ?? teacher.teacherHourlyRate), 0);
        const amount = input.amount ?? expectedAmount;
        if (!Number.isInteger(amount) || amount <= 0) {
          throw new Error("Informe um valor pago maior que zero.");
        }
        const classIds = unpaid.map((c) => c.id).sort();
        const hash = createHash("sha256").update(classIds.join(",")).digest("hex").slice(0, 16);
        return {
          teacherId,
          amount,
          month,
          year,
          method: "manual" as const,
          paidAt,
          markedById: actor.id,
          markedByName: actor.name,
          manualNote: note,
          pixKey: teacher.pixKey ?? null,
          pixKeyType: teacher.pixType ?? null,
          externalId: `manual-${teacherId}-${year}-${month + 1}-${hash}`,
          description: `Pagamento FluencyLab (registrado manualmente) - ${month + 1}/${year}`,
          metadata: {
            classIds,
            teacherName: teacher.name,
            emailSent: false,
            ...(amount !== expectedAmount ? { expectedAmount } : {}),
          },
        };
      },
      { initialStatus: "completed" }
    );

    await payoutRepository.insertAuditLog({
      payoutId: payout.id,
      teacherId,
      actorId: actor.id,
      actorName: actor.name,
      action: "manual_mark",
      amount: payout.amount,
      classIds: classes.map((c) => c.id),
      reason: note,
    });

    if (input.notifyTeacher) {
      try {
        await resend.emails.send({
          from: "FluencyLab <financeiro@fluencylab.me>",
          to: teacher.email,
          subject: `Seu pagamento de ${month + 1}/${year} foi registrado`,
          react: TeacherPayoutEmail({
            teacherName: teacher.name,
            month: month + 1,
            year,
            amount: payout.amount,
            classes: classes.map(c => ({
              date: c.startAt,
              studentName: c.student?.name || "N/A",
              rate: c.teacherHourlyRate ?? teacher.teacherHourlyRate,
              status: c.status
            }))
          }),
        });
        await payoutRepository.updatePayout(payout.id, {
          metadata: { ...payout.metadata!, emailSent: true }
        });
      } catch (emailError) {
        console.error("[payoutService] Failed to send manual payout email:", emailError);
      }
    }

    return payout;
  },

  /** Desfaz uma marcação manual: solta as aulas e apaga o repasse. Recusa repasse do AbacatePay. */
  async undoManualPayout(input: { payoutId: string; reason: string; actor: { id: string; name: string } }) {
    const existing = await payoutRepository.findById(input.payoutId);
    if (!existing) throw new Error("Pagamento não encontrado.");
    if (existing.method !== "manual") {
      throw new Error("Só dá para desfazer pagamentos registrados manualmente.");
    }

    const result = await payoutRepository.deleteManualPayout(input.payoutId);
    if (!result) throw new Error("Pagamento não encontrado.");

    await payoutRepository.insertAuditLog({
      payoutId: result.payout.id,
      teacherId: result.payout.teacherId,
      actorId: input.actor.id,
      actorName: input.actor.name,
      action: "manual_undo",
      amount: result.payout.amount,
      classIds: result.classIds,
      reason: input.reason.trim(),
    });

    return { teacherId: result.payout.teacherId, releasedClasses: result.classIds.length };
  },

  async getTotalPayouts(start: Date, end: Date) {
    return payoutRepository.sumPayouts({ status: "completed", start, end });
  },

  /**
   * Histórico de repasses. Quem marcou e a observação de um repasse manual são internos:
   * só voltam com `includeInternal` (admin/manager). O professor recebe esses campos nulos.
   */
  async getTeacherPayoutHistory(teacherId: string, options: { includeInternal?: boolean } = {}) {
    const history = await payoutRepository.findPayoutsByTeacher(teacherId);
    if (options.includeInternal) return history;
    return history.map((p) => ({ ...p, markedById: null, markedByName: null, manualNote: null }));
  },

  async getEarningsProjections(teacherId: string, month?: number, year?: number) {
    const today = new Date();
    const targetMonth = month !== undefined ? month : today.getMonth();
    const targetYear = year !== undefined ? year : today.getFullYear();

    const teacher = await userService.getUserById(teacherId);
    if (!teacher) throw new Error("Teacher not found");

    let start: Date;
    let end: Date;

    if (targetMonth === -1) {
      // All months of the target year
      start = new Date(targetYear, 0, 1);
      end = new Date(targetYear, 11, 31, 23, 59, 59);
    } else {
      start = new Date(targetYear, targetMonth, 1);
      end = new Date(targetYear, targetMonth + 1, 0, 23, 59, 59);
    }

    // 1. Pending: every completed/no-show class not yet linked to a payout.
    // This is a running balance owed to the teacher, so it always reflects the
    // full backlog regardless of the month/year filter selected in the UI.
    const unpaidClasses = await payoutRepository.findUnpaidClassesByTeacher(teacherId, new Date(2000, 0, 1), today);
    const pendingAmount = unpaidClasses.reduce((sum, cls) => sum + (cls.teacherHourlyRate ?? teacher.teacherHourlyRate), 0);

    // Split the backlog into "this month" vs "older than this month" so the UI can
    // flag overdue amounts separately from the normal, still-open current month.
    const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const currentMonthClasses = unpaidClasses.filter(cls => new Date(cls.startAt) >= currentMonthStart);
    const previousMonthsClasses = unpaidClasses.filter(cls => new Date(cls.startAt) < currentMonthStart);
    const currentMonthAmount = currentMonthClasses.reduce((sum, cls) => sum + (cls.teacherHourlyRate ?? teacher.teacherHourlyRate), 0);
    const previousMonthsAmount = previousMonthsClasses.reduce((sum, cls) => sum + (cls.teacherHourlyRate ?? teacher.teacherHourlyRate), 0);

    // 2. Projected: classes already scheduled within the selected period that
    // haven't happened yet. Only meaningful for periods that still have time left.
    let futureStart = start;
    if (targetMonth === -1) {
      if (targetYear === today.getFullYear()) {
        futureStart = today;
      } else if (targetYear < today.getFullYear()) {
        futureStart = end;
      }
    } else {
      if (targetYear === today.getFullYear() && targetMonth === today.getMonth()) {
        futureStart = today;
      } else if (new Date(targetYear, targetMonth, 1) < new Date(today.getFullYear(), today.getMonth(), 1)) {
        futureStart = end;
      }
    }

    let scheduledClasses: Awaited<ReturnType<typeof payoutRepository.findScheduledClassesByTeacher>> = [];
    if (futureStart < end) {
      scheduledClasses = await payoutRepository.findScheduledClassesByTeacher(teacherId, futureStart, end);
    }
    const projectedAmount = scheduledClasses.reduce((sum, cls) => sum + (cls.teacherHourlyRate ?? teacher.teacherHourlyRate), 0);

    const toBreakdown = (cls: { id: string; startAt: Date; teacherHourlyRate: number | null; student?: { name: string | null } | null }) => ({
      id: cls.id,
      startAt: cls.startAt,
      studentName: cls.student?.name ?? null,
      amount: cls.teacherHourlyRate ?? teacher.teacherHourlyRate,
    });

    return {
      pending: {
        amount: pendingAmount,
        count: unpaidClasses.length,
        classes: unpaidClasses.map(toBreakdown),
        currentMonthAmount,
        currentMonthCount: currentMonthClasses.length,
        previousMonthsAmount,
        previousMonthsCount: previousMonthsClasses.length,
      },
      projected: {
        amount: projectedAmount,
        count: scheduledClasses.length,
        classes: scheduledClasses.map(toBreakdown),
      },
      total: pendingAmount + projectedAmount,
    };
  },

  async resendPayoutEmail(payoutId: string) {
    const payout = await db.query.payoutsTable.findFirst({
      where: eq(payoutsTable.id, payoutId),
      with: {
        teacher: true,
        classes: {
          with: {
            student: {
              columns: {
                name: true,
              }
            }
          }
        }
      }
    });

    if (!payout) {
      throw new Error("Pagamento não encontrado.");
    }

    const { teacher, classes } = payout;
    if (!teacher) {
      throw new Error("Professor não encontrado para este pagamento.");
    }

    // Send Email Report
    await resend.emails.send({
      from: "FluencyLab <financeiro@fluencylab.me>",
      to: teacher.email,
      subject: `Seu pagamento de ${payout.month + 1}/${payout.year} foi processado! (Reenvio)`,
      react: TeacherPayoutEmail({
        teacherName: teacher.name,
        month: payout.month + 1,
        year: payout.year,
        amount: payout.amount,
        classes: classes.map(c => ({
          date: c.startAt,
          studentName: c.student?.name || "N/A",
          rate: c.teacherHourlyRate ?? teacher.teacherHourlyRate,
          status: c.status
        }))
      }),
    });

    await payoutRepository.updatePayout(payout.id, {
      metadata: { ...payout.metadata!, emailSent: true }
    });

    return payout;
  },

  async updatePayoutReceipt(payoutId: string, receiptUrl: string) {
    return payoutRepository.updatePayout(payoutId, {
      receiptUrl,
    });
  },

  async updatePayoutInvoice(payoutId: string, invoiceUrl: string) {
    return payoutRepository.updatePayout(payoutId, {
      invoiceUrl,
    });
  }
};
