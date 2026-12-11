/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/env/server", () => ({ env: { ABACATEPAY_PAYOUT_FEE_CENTS: 80 } }));
vi.mock("@/lib/resend", () => ({ resend: { emails: { send: vi.fn() } } }));
vi.mock("@/lib/cryptography", () => ({ decrypt: (v: string) => v }));
vi.mock("../../communication/templates/TeacherPayoutEmail", () => ({ default: () => null }));
vi.mock("../../finance/finance.service", () => ({ financeService: { createTransaction: vi.fn() } }));

vi.mock("@/lib/abacate-pay", () => ({ sendPix: vi.fn() }));

vi.mock("../../user/user.service", () => ({
  userService: {
    getUserById: vi.fn().mockResolvedValue({
      id: "t1", name: "Prof", email: "p@test.com", pixKey: "key", pixType: "email", teacherHourlyRate: 5000,
    }),
  },
}));

vi.mock("../payout.repository", () => ({
  payoutRepository: {
    reservePayout: vi.fn(),
    updatePayout: vi.fn(),
    releasePayoutClasses: vi.fn(),
    insertAuditLog: vi.fn(),
    findById: vi.fn(),
    deleteManualPayout: vi.fn(),
    findPayoutsByTeacher: vi.fn(),
  },
}));

import { payoutService } from "../payout.service";
import { payoutRepository } from "../payout.repository";
import { sendPix } from "@/lib/abacate-pay";
import { PixProviderRejectedError } from "@/lib/payment-errors";
import { resend } from "@/lib/resend";
import { financeService } from "../../finance/finance.service";

const classes = [
  { id: "c2", teacherHourlyRate: 5000, startAt: new Date(), status: "completed", student: { name: "A" } },
  { id: "c1", teacherHourlyRate: null, startAt: new Date(), status: "completed", student: { name: "B" } },
];

function mockReserveCallingBuild(available: any[] = classes) {
  (payoutRepository.reservePayout as any).mockImplementation(
    async (_t: string, _m: number, _y: number, _s: Date, _e: Date, build: (c: any[]) => any, options?: { initialStatus?: string }) => {
      const data = build(available);
      return { payout: { id: "p1", status: options?.initialStatus ?? "pending", ...data }, classes: available };
    }
  );
}

describe("payoutService.processPayout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (payoutRepository.updatePayout as any).mockImplementation(async (id: string, d: any) => ({ id, metadata: {}, ...d }));
  });

  it("reserva antes de enviar o PIX e usa externalId determinístico", async () => {
    mockReserveCallingBuild();
    (sendPix as any).mockResolvedValue({ id: "abc" });

    await payoutService.processPayout("t1", 10, 2026);
    const first = (sendPix as any).mock.calls[0][0];

    await payoutService.processPayout("t1", 10, 2026);
    const second = (sendPix as any).mock.calls[1][0];

    expect(first.amount).toBe(10000);
    expect(first.externalId).toMatch(/^payout-t1-2026-11-[0-9a-f]{16}$/);
    expect(second.externalId).toBe(first.externalId);
    expect((payoutRepository.reservePayout as any).mock.invocationCallOrder[0])
      .toBeLessThan((sendPix as any).mock.invocationCallOrder[0]);
    expect(payoutRepository.updatePayout).toHaveBeenCalledWith("p1", { status: "completed", abacatePayoutId: "abc", paidAt: expect.any(Date) });
  });

  it("não envia PIX quando a reserva falha (outra execução já pegou as aulas)", async () => {
    (payoutRepository.reservePayout as any).mockRejectedValue(new Error("As aulas do período mudaram"));
    await expect(payoutService.processPayout("t1", 10, 2026)).rejects.toThrow("mudaram");
    expect(sendPix).not.toHaveBeenCalled();
  });

  it("recusa explícita do provedor marca failed e libera as aulas", async () => {
    mockReserveCallingBuild();
    (sendPix as any).mockRejectedValue(new PixProviderRejectedError("chave inválida"));
    await expect(payoutService.processPayout("t1", 10, 2026)).rejects.toThrow("chave inválida");
    expect(payoutRepository.updatePayout).toHaveBeenCalledWith("p1", { status: "failed" });
    expect(payoutRepository.releasePayoutClasses).toHaveBeenCalledWith("p1");
  });

  it("erro de rede mantém o repasse pendente e as aulas vinculadas", async () => {
    mockReserveCallingBuild();
    (sendPix as any).mockRejectedValue(new TypeError("fetch failed"));
    await expect(payoutService.processPayout("t1", 10, 2026)).rejects.toThrow("pendente");
    expect(payoutRepository.updatePayout).not.toHaveBeenCalled();
    expect(payoutRepository.releasePayoutClasses).not.toHaveBeenCalled();
  });
});

describe("payoutService.markPaidManually", () => {
  const actor = { id: "admin1", name: "Admin" };
  const paidAt = new Date(2026, 11, 10, 12);

  beforeEach(() => {
    vi.clearAllMocks();
    (payoutRepository.updatePayout as any).mockImplementation(async (id: string, d: any) => ({ id, metadata: {}, ...d }));
  });

  it("registra como pago sem enviar PIX nem lançar taxa do gateway", async () => {
    mockReserveCallingBuild();

    const payout: any = await payoutService.markPaidManually({
      teacherId: "t1", month: 10, year: 2026, paidAt, notifyTeacher: false, actor, note: "PIX conta Inter",
    });

    const [, , , , , , options] = (payoutRepository.reservePayout as any).mock.calls[0];
    expect(options).toEqual({ initialStatus: "completed" });
    expect(payout.status).toBe("completed");
    expect(payout.method).toBe("manual");
    expect(payout.amount).toBe(10000);
    expect(payout.paidAt).toBe(paidAt);
    expect(payout.markedById).toBe("admin1");
    expect(payout.manualNote).toBe("PIX conta Inter");
    expect(payout.externalId).toMatch(/^manual-t1-2026-11-[0-9a-f]{16}$/);
    expect(payout.metadata.expectedAmount).toBeUndefined();
    expect(sendPix).not.toHaveBeenCalled();
    expect(financeService.createTransaction).not.toHaveBeenCalled();
    expect(resend.emails.send).not.toHaveBeenCalled();
    expect(payoutRepository.insertAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      payoutId: "p1", action: "manual_mark", actorId: "admin1", amount: 10000, classIds: ["c2", "c1"],
    }));
  });

  it("aceita valor diferente da soma e guarda a soma esperada", async () => {
    mockReserveCallingBuild();
    const payout: any = await payoutService.markPaidManually({
      teacherId: "t1", month: 10, year: 2026, paidAt, amount: 9500, notifyTeacher: false, actor,
    });
    expect(payout.amount).toBe(9500);
    expect(payout.metadata.expectedAmount).toBe(10000);
  });

  it("falha quando não há aulas pendentes (mês já pago, manual ou automático)", async () => {
    mockReserveCallingBuild([]);
    await expect(payoutService.markPaidManually({
      teacherId: "t1", month: 10, year: 2026, paidAt, notifyTeacher: false, actor,
    })).rejects.toThrow("Não há aulas pendentes");
    expect(payoutRepository.insertAuditLog).not.toHaveBeenCalled();
  });

  it("recusa data de pagamento no futuro", async () => {
    await expect(payoutService.markPaidManually({
      teacherId: "t1", month: 10, year: 2026, paidAt: new Date(Date.now() + 86400000), notifyTeacher: false, actor,
    })).rejects.toThrow("futuro");
    expect(payoutRepository.reservePayout).not.toHaveBeenCalled();
  });

  it("avisa o professor por e-mail quando pedido", async () => {
    mockReserveCallingBuild();
    await payoutService.markPaidManually({
      teacherId: "t1", month: 10, year: 2026, paidAt, notifyTeacher: true, actor,
    });
    expect(resend.emails.send).toHaveBeenCalledTimes(1);
    expect(payoutRepository.updatePayout).toHaveBeenCalledWith("p1", expect.objectContaining({
      metadata: expect.objectContaining({ emailSent: true }),
    }));
  });
});

describe("payoutService.undoManualPayout", () => {
  const actor = { id: "admin1", name: "Admin" };

  beforeEach(() => vi.clearAllMocks());

  it("solta as aulas e grava auditoria", async () => {
    (payoutRepository.findById as any).mockResolvedValue({ id: "p1", method: "manual" });
    (payoutRepository.deleteManualPayout as any).mockResolvedValue({
      payout: { id: "p1", teacherId: "t1", amount: 10000 }, classIds: ["c1", "c2"],
    });

    const result = await payoutService.undoManualPayout({ payoutId: "p1", reason: "valor errado", actor });

    expect(result).toEqual({ teacherId: "t1", releasedClasses: 2 });
    expect(payoutRepository.insertAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      payoutId: "p1", action: "manual_undo", reason: "valor errado", classIds: ["c1", "c2"],
    }));
  });

  it("recusa repasse feito pelo AbacatePay", async () => {
    (payoutRepository.findById as any).mockResolvedValue({ id: "p1", method: "abacatepay" });
    await expect(payoutService.undoManualPayout({ payoutId: "p1", reason: "teste", actor }))
      .rejects.toThrow("registrados manualmente");
    expect(payoutRepository.deleteManualPayout).not.toHaveBeenCalled();
  });
});

describe("payoutService.getTeacherPayoutHistory", () => {
  it("esconde quem marcou e a observação de quem não é da equipe", async () => {
    (payoutRepository.findPayoutsByTeacher as any).mockResolvedValue([
      { id: "p1", method: "manual", markedById: "a", markedByName: "Admin", manualNote: "interno" },
    ]);
    const forTeacher: any[] = await payoutService.getTeacherPayoutHistory("t1");
    expect(forTeacher[0]).toMatchObject({ markedById: null, markedByName: null, manualNote: null });

    const forStaff: any[] = await payoutService.getTeacherPayoutHistory("t1", { includeInternal: true });
    expect(forStaff[0].manualNote).toBe("interno");
  });
});
