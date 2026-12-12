"use client";

import { useState, useEffect, useCallback } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useTranslations } from "next-intl";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Loader2, CheckCircle2, Info, Lock, Banknote } from "lucide-react";
import { Vault, VaultContent, VaultHeader, VaultTitle, VaultTrigger } from "@/components/ui/vault";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { notify } from "@/components/ui/toaster";
import { SlotInstanceWithDetails } from "@/modules/scheduling/scheduling.types";
import {
  markPayoutPaidManuallyAction,
  getTeacherUnpaidClassesAction,
  checkCurrentSudoRequirementAction,
} from "../payout.actions";

interface ManualPayoutVaultProps {
  teacherId: string;
  teacherHourlyRate: number;
  month: number;
  year: number;
  onSuccess: () => void;
}

const manualPayoutFormSchema = z.object({
  paidAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Informe a data do pagamento."),
  amount: z.string().min(1, "Informe o valor pago."),
  note: z.string().max(500, "Máximo de 500 caracteres.").optional(),
  notifyTeacher: z.boolean(),
  password: z.string().optional(),
});

type ManualPayoutFormValues = z.input<typeof manualPayoutFormSchema>;

/** "1.234,56", "1234,56" ou "1234.56" → centavos. */
function parseBRLToCents(value: string): number | null {
  const clean = value.replace(/[R$\s]/g, "");
  if (!clean) return null;
  const normalized = clean.includes(",")
    ? clean.replace(/\./g, "").replace(",", ".")
    : clean;
  const amount = Number(normalized);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return Math.round(amount * 100);
}

function centsToInput(cents: number) {
  return (cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatBRL(cents: number) {
  return (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

export function ManualPayoutVault({
  teacherId,
  teacherHourlyRate,
  month,
  year,
  onSuccess,
}: ManualPayoutVaultProps) {
  const t = useTranslations("UserManagement");
  const tCommon = useTranslations("Common");
  const [classes, setClasses] = useState<SlotInstanceWithDetails[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [needsPassword, setNeedsPassword] = useState(true);

  const today = format(new Date(), "yyyy-MM-dd");
  const form = useForm<ManualPayoutFormValues>({
    resolver: zodResolver(manualPayoutFormSchema),
    defaultValues: { paidAt: today, amount: "", note: "", notifyTeacher: false, password: "" },
  });
  const { register, handleSubmit, watch, setValue, reset, formState } = form;

  const total = classes.reduce((sum, cls) => sum + (cls.teacherHourlyRate ?? teacherHourlyRate), 0);

  const fetchUnpaid = useCallback(async () => {
    setIsLoading(true);
    const result = await getTeacherUnpaidClassesAction({ teacherId, month, year });
    const unpaid = result?.data?.success ? (result.data.data || []) : [];
    setClasses(unpaid);
    const sum = unpaid.reduce((acc, cls) => acc + (cls.teacherHourlyRate ?? teacherHourlyRate), 0);
    reset({
      paidAt: format(new Date(), "yyyy-MM-dd"),
      amount: sum > 0 ? centsToInput(sum) : "",
      note: "",
      notifyTeacher: false,
      password: "",
    });
    setIsLoading(false);
  }, [teacherId, month, year, teacherHourlyRate, reset]);

  useEffect(() => {
    const init = async () => {
      if (!isOpen) return;
      await fetchUnpaid();
      const res = await checkCurrentSudoRequirementAction();
      if (res?.data?.success) {
        setNeedsPassword(res.data.hasPassword);
      }
    };
    init();
  }, [isOpen, fetchUnpaid]);

  const amountInput = watch("amount");
  const amountCents = parseBRLToCents(amountInput || "");
  const amountDiffers = amountCents !== null && total > 0 && amountCents !== total;
  const notifyTeacher = watch("notifyTeacher");

  const onSubmit = async (values: ManualPayoutFormValues) => {
    const cents = parseBRLToCents(values.amount);
    if (cents === null) {
      notify.error("Valor pago inválido.");
      return;
    }
    if (needsPassword && !values.password) {
      notify.error("Senha administrativa obrigatória");
      return;
    }

    // Hoje = agora (não pode ficar no futuro); outro dia = meio-dia local, para não virar a data no fuso.
    const paidAt = values.paidAt === format(new Date(), "yyyy-MM-dd")
      ? new Date()
      : new Date(`${values.paidAt}T12:00:00`);

    const result = await markPayoutPaidManuallyAction({
      teacherId,
      month,
      year,
      paidAt,
      amount: cents,
      note: values.note?.trim() || undefined,
      notifyTeacher: values.notifyTeacher,
      password: values.password || undefined,
    });

    if (result?.data?.success) {
      notify.success(t("manualPayoutSuccess") || "Pagamento registrado como pago.");
      setIsOpen(false);
      onSuccess();
    } else {
      notify.error(result?.data?.error || result?.serverError || "Erro ao registrar pagamento.");
    }
  };

  const competence = format(new Date(year, month, 1), "MMMM yyyy", { locale: ptBR });

  return (
    <Vault open={isOpen} onOpenChange={setIsOpen}>
      <VaultTrigger asChild>
        <Button variant="outline" className="w-full gap-2 font-bold h-12">
          <Banknote className="w-4 h-4" />
          {t("manualPayout") || "Marcar como pago manualmente"}
        </Button>
      </VaultTrigger>
      <VaultContent>
        <VaultHeader>
          <VaultTitle>{t("manualPayoutTitle") || "Registrar pagamento feito por fora"}</VaultTitle>
        </VaultHeader>

        <form onSubmit={handleSubmit(onSubmit)} className="p-6 space-y-6">
          <div className="p-4 rounded-lg bg-blue-500/10 border border-blue-500/20 flex items-start gap-3">
            <Info className="w-5 h-5 text-blue-500 shrink-0 mt-0.5" />
            <p className="text-xs text-blue-500/90 leading-relaxed">
              {t("manualPayoutInfo") ||
                "Use quando você já pagou o professor por fora da plataforma. Nenhum PIX é enviado: as aulas abaixo ficam marcadas como pagas e saem do Processar Pagamento. Competência:"}
              {" "}<strong className="capitalize">{competence}</strong>
            </p>
          </div>

          {/* Classes List */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                {t("pendingClasses")} ({classes.length})
              </p>
              <p className="text-sm font-black">{formatBRL(total)}</p>
            </div>
            <div className="max-h-[220px] overflow-y-auto space-y-2 pr-2 custom-scrollbar">
              {isLoading ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
                </div>
              ) : classes.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-8">
                  {t("noPendingClasses")}
                </p>
              ) : (
                classes.map((cls) => (
                  <div key={cls.id} className="flex items-center justify-between p-3 rounded-lg border bg-muted/30">
                    <div>
                      <p className="text-sm font-bold">{cls.student?.name}</p>
                      <p className="text-[10px] text-muted-foreground">
                        {format(new Date(cls.startAt), "dd/MM/yyyy HH:mm", { locale: ptBR })}
                      </p>
                    </div>
                    <p className="text-sm font-black">{formatBRL(cls.teacherHourlyRate ?? teacherHourlyRate)}</p>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Fields */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="manual-paid-at" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                {t("manualPayoutDate") || "Data do pagamento"}
              </Label>
              <Input id="manual-paid-at" type="date" max={today} className="h-10" {...register("paidAt")} />
              {formState.errors.paidAt && (
                <p className="text-[11px] text-destructive">{formState.errors.paidAt.message}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="manual-amount" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                {t("manualPayoutAmount") || "Valor pago (R$)"}
              </Label>
              <Input id="manual-amount" inputMode="decimal" className="h-10" {...register("amount")} />
              {formState.errors.amount && (
                <p className="text-[11px] text-destructive">{formState.errors.amount.message}</p>
              )}
            </div>
          </div>

          {amountDiffers && (
            <p className="text-[11px] font-bold text-amber-500">
              {t("manualPayoutAmountDiffers") || "O valor é diferente da soma das aulas"} ({formatBRL(total)}).
              {" "}{t("manualPayoutAmountDiffersHint") || "A diferença fica registrada."}
            </p>
          )}

          <div className="space-y-2">
            <Label htmlFor="manual-note" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
              {t("manualPayoutNote") || "Observação (só admin vê)"}
            </Label>
            <Textarea
              id="manual-note"
              rows={2}
              placeholder={t("manualPayoutNotePlaceholder") || "Ex.: PIX feito pela conta Inter PJ"}
              {...register("note")}
            />
          </div>

          <div className="flex items-center gap-2">
            <Checkbox
              id="manual-notify"
              checked={!!notifyTeacher}
              onCheckedChange={(checked) => setValue("notifyTeacher", checked)}
              className="h-4 w-4"
            />
            <label htmlFor="manual-notify" className="text-xs font-bold cursor-pointer select-none">
              {t("manualPayoutNotify") || "Avisar o professor por e-mail"}
            </label>
          </div>

          {needsPassword ? (
            <div className="space-y-3 p-4 rounded-lg border bg-muted/20">
              <div className="flex items-center gap-2 mb-1">
                <Lock className="w-3.5 h-3.5 text-muted-foreground" />
                <Label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                  Confirmação de Identidade
                </Label>
              </div>
              <Input
                type="password"
                placeholder="Sua senha de administrador"
                className="h-10 bg-background"
                autoComplete="current-password"
                {...register("password")}
                disabled={formState.isSubmitting}
              />
            </div>
          ) : (
            <div className="p-4 rounded-lg border bg-muted/5 flex items-center gap-3">
              <CheckCircle2 className="w-4 h-4 text-green-500" />
              <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                Identidade verificada via Google
              </p>
            </div>
          )}

          <Button
            type="submit"
            className="w-full h-12 font-black uppercase tracking-widest text-sm"
            disabled={formState.isSubmitting || isLoading || classes.length === 0}
          >
            {formState.isSubmitting ? (
              <Loader2 className="w-4 h-4 animate-spin mr-2" />
            ) : (
              <CheckCircle2 className="w-4 h-4 mr-2" />
            )}
            {formState.isSubmitting ? tCommon("loading") || "..." : t("manualPayoutConfirm") || "Registrar pagamento"}
          </Button>
        </form>
      </VaultContent>
    </Vault>
  );
}
