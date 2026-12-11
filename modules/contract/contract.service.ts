import "server-only";
import { contractRepository } from "./contract.repository";
import { userService } from "../user/user.service";
import { encrypt, decrypt, generateIntegrityHash } from "@/lib/cryptography";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { adminStorage } from "@/lib/firebase-admin";
import { injectTemplateData } from "./contract.service.utils";
import { communicationService } from "../communication/communication.service";
import { env } from "@/env/client";
import { billingService } from "../billing/billing.service";
import { brtCivilDate, isEarlyRenewalWindow } from "../billing/billing.dates";
import { addDays, addMonths } from "date-fns";
import { ContractSignatureMetadata, SchoolSettings, ContractInstance } from "./contract.schema";
import type { ContractSchoolInfo } from "./contract.types";
import { schedulingService } from "../scheduling/scheduling.service";

// Contratos que vencem em até este prazo entram na checagem de renovação
// adiantada: a 1ª parcela do próximo ciclo cai no mês seguinte à última parcela
// (no máximo ~1 mês antes do vencimento) e a janela de renovação é de 7 dias.
const EARLY_RENEWAL_SCAN_DAYS = 45;

interface GuardianData {
  name: string;
  taxId: string;
  relationship: string;
}

function decodeHtml(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function cleanContractHtml(html: string): string {
  let text = html;
  
  // Replace block tags with newlines
  text = text.replace(/<\/p>/gi, "\n\n");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/div>/gi, "\n");
  text = text.replace(/<\/h[1-6]>/gi, "\n\n");
  text = text.replace(/<\/li>/gi, "\n");
  text = text.replace(/<\/tr>/gi, "\n");
  
  // Strip all remaining HTML tags
  text = text.replace(/<[^>]*>?/gm, "");
  
  // Collapse multiple newlines
  text = text.replace(/\n{3,}/g, "\n\n");

  // Decode HTML entities
  text = decodeHtml(text);
  
  return text;
}

/**
 * Service de Contratos (FluencyLab)
 * 
 * Orquestra a lógica de negócio, segurança e integrações (PDF/Storage).
 * Segue o padrão "Fat Server".
 */
export const contractService = {
  /**
   * Gera uma URL assinada para download de um arquivo do Storage.
   */
  async getSignedUrl(path: string): Promise<string> {
    const bucket = adminStorage.bucket(env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET);
    const [url] = await bucket.file(path).getSignedUrl({
      action: "read",
      expires: Date.now() + 1000 * 60 * 60, // 1 hora
    });
    return url;
  },

  /**
   * Cria ou atualiza um template com versionamento automático.
   */
  async createTemplate(data: { 
    name: string; 
    content: string; 
    region: "BR" | "US"; 
    type: "student" | "teacher";
    partyType?: "individual" | "business";
    durationMonths?: number | null;
  }) {
    const lastTemplate = await contractRepository.findLastTemplateVersion(data.name, data.region);
    const nextVersion = lastTemplate ? (parseInt(lastTemplate.version) + 1).toString() : "1";

    // Desativa templates anteriores do mesmo tipo e região para que apenas o novo seja ativo
    await contractRepository.deactivateTemplatesByTypeAndRegion(data.type, data.region);

    return contractRepository.insertTemplate({
      ...data,
      version: nextVersion,
      isActive: true,
    });
  },

  /**
   * Gera o documento assinado de um template: injeta os dados (snapshot),
   * calcula o hash de integridade e salva o PDF com o selo de verificação.
   * Usado na assinatura pelo usuário e na renovação automática.
   */
  async buildSignedDocument(params: {
    template: { name: string; content: string; region: "BR" | "US" };
    user: NonNullable<Awaited<ReturnType<typeof userService.getUser>>>;
    instanceId: string;
    guardianData?: GuardianData;
    durationMonths: number;
  }) {
    const { template, user, instanceId, guardianData, durationMonths } = params;

    // Configurações da escola (Escola Única)
    const schoolSettings = await contractRepository.getSchoolSettings();
    if (!schoolSettings) {
      throw new Error("Configurações da escola (CNPJ/Endereço) não encontradas no sistema.");
    }

    const decryptedTaxId = user.taxId && user.taxId.includes(":") ? decrypt(user.taxId) : user.taxId;
    const decryptedBusinessTaxId = user.businessTaxId && user.businessTaxId.includes(":") ? decrypt(user.businessTaxId) : user.businessTaxId;
    const decryptedPixKey = user.pixKey && user.pixKey.includes(":") ? decrypt(user.pixKey) : user.pixKey;

    // Injeção de Dados e Geração de Conteúdo Final (Snapshot)
    const finalContent = injectTemplateData(template.content, {
      user: {
        name: user.name,
        email: user.email,
        taxId: decryptedTaxId ?? "",
        businessTaxId: decryptedBusinessTaxId ?? "",
        pixKey: decryptedPixKey ?? "",
      },
      guardian: guardianData,
      school: {
        ...schoolSettings,
        // O CNPJ é guardado criptografado; sem isso o contrato assinado
        // renderizaria o ciphertext no lugar do número.
        taxId: schoolSettings.taxId.includes(":")
          ? decrypt(schoolSettings.taxId)
          : schoolSettings.taxId,
      },
      date: new Date().toLocaleDateString(template.region === "US" ? "en-US" : "pt-BR"),
      contract: {
        durationMonths,
      },
    });

    // Integridade: Hash SHA-256 do conteúdo + metadados
    const metadata = { userId: user.id, timestamp: new Date().toISOString() };
    const hashData = finalContent + JSON.stringify(metadata);
    const integrityHash = generateIntegrityHash(hashData, metadata);

    // Geração de PDF e Upload para Firebase Storage
    // Adicionamos o Integrity Hash e o link de verificação no PDF
    const signeeName = guardianData
      ? `${guardianData.name} (Responsável por ${user.name})`
      : user.name;

    const baseUrl = env.NEXT_PUBLIC_APP_URL.endsWith("/")
      ? env.NEXT_PUBLIC_APP_URL.slice(0, -1)
      : env.NEXT_PUBLIC_APP_URL;
    const verificationUrl = `${baseUrl}/verify/${integrityHash}`;
    const pdfBytes = await this.generatePDF(
      template.name,
      finalContent,
      signeeName,
      { hash: integrityHash, url: verificationUrl }
    );
    const pdfPath = `contracts/${user.id}/${instanceId}_${Date.now()}.pdf`;

    const bucket = adminStorage.bucket(env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET);

    try {
      const file = bucket.file(pdfPath);
      await file.save(Buffer.from(pdfBytes), {
        metadata: {
          contentType: "application/pdf",
          metadata: {
            ownerId: user.id,
            instanceId: instanceId,
            hash: integrityHash
          }
        },
      });
    } catch (error) {
      console.error("[ContractService.buildSignedDocument] PDF Storage Error:", error);
      throw new Error("Erro ao salvar o arquivo PDF do contrato.");
    }

    return { finalContent, integrityHash, pdfPath, pdfBytes };
  },

  /**
   * Realiza a assinatura digital de um contrato com auditoria forense.
   */
  async signContract(
    userId: string, 
    instanceId: string, 
    guardianData?: GuardianData,
    auditMetadata?: { 
      ip: string; 
      userAgent: string;
      browser?: string;
      os?: string;
      location?: string;
      fingerprint?: string;
    }
  ) {
    // 1. Validações de Existência e Permissão (ABAC)
    const instance = await contractRepository.findInstanceById(instanceId);
    
    if (!instance) {
      throw new Error("Contrato não encontrado.");
    }
    
    if (instance.status !== "pending") {
      throw new Error("Este contrato já foi assinado ou está cancelado.");
    }
    
    if (instance.userId !== userId) {
      throw new Error("Você não tem permissão para assinar este contrato.");
    }

    const user = await userService.getUser(userId);
    if (!user) {
      throw new Error("Usuário associado ao contrato não encontrado.");
    }

    // 2. Obter duração em meses
    const subscription = await billingService.getActiveSubscription(userId);
    const durationMonths = instance.durationMonths || 
      (user.role === "teacher" ? instance.template.durationMonths : subscription?.plan?.durationMonths) || 
      6;

    const { finalContent, integrityHash, pdfPath, pdfBytes } = await this.buildSignedDocument({
      template: instance.template,
      user,
      instanceId,
      guardianData,
      durationMonths,
    });

    // 5. Segurança: Criptografia de dados sensíveis do responsável (PII)
    // Se o aluno for menor, salvamos os dados do responsável criptografados na instância.
    const encryptedGuardianData = guardianData ? encrypt(JSON.stringify(guardianData)) : null;

    const bucket = adminStorage.bucket(env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET);

    // 6.5 Calcular expiração baseada na duração obtida
    // Renovação adiantada: o ciclo novo começa no vencimento do contrato antigo.
    const signNow = new Date();
    const termStart =
      instance.parentInstanceId && subscription?.startDate && subscription.startDate > signNow
        ? subscription.startDate
        : signNow;
    const expiresAt = addMonths(termStart, durationMonths);

    // 7. Persistência Final: Transação de atualização
    await contractRepository.updateInstance(instanceId, {
      status: "signed",
      signedAt: new Date(),
      expiresAt: expiresAt,
      subscriptionId: instance.subscriptionId || subscription?.id,
      signedContent: finalContent,
      integrityHash: integrityHash,
      pdfUrl: pdfPath,
      guardianData: encryptedGuardianData as unknown as Record<string, unknown>,
    });

    // Advance onboarding step if user is in onboarding and role is student/teacher
    if (!user.onboarded && user.onboardingStep === 4) {
      await userService.updateUser(userId, { onboardingStep: 5 });
    }

    // 7.1 Auditoria: Registro forense (IP/UA)
    if (auditMetadata) {
      await contractRepository.saveSignatureMetadata({
        instanceId,
        ipAddress: auditMetadata.ip,
        userAgent: auditMetadata.userAgent,
        browser: auditMetadata.browser,
        os: auditMetadata.os,
        location: auditMetadata.location,
        fingerprint: auditMetadata.fingerprint,
      });
    }

    // 8. Generate Signed URL for immediate download
    const [downloadUrl] = await bucket.file(pdfPath).getSignedUrl({
      action: "read",
      expires: Date.now() + 1000 * 60 * 60, // 1 hour
    });

    // 9. Notificação e Envio de E-mail
    // Fazemos o envio em background para não travar o retorno, mas aguardamos o e-mail principal
    try {
      await communicationService.sendContractSignedEmail(
        user.email, 
        user.name, 
        instance.template.name, 
        pdfBytes
      );
    } catch (error) {
      console.error("[ContractService.signContract] Email Error:", error);
      // Não travamos o processo se apenas o e-mail falhar, já que o contrato está assinado e salvo
    }

    return { 
      pdfPath,
      downloadUrl,
      success: true 
    };
  },

  /**
   * Solicita o cancelamento de um contrato.
   * Integra com o Billing para verificar taxas.
   */
  async requestCancellation(instanceId: string) {
    const instance = await contractRepository.findInstanceById(instanceId);
    if (!instance) throw new Error("Contrato não encontrado.");
    
    // Se não houver subscriptionId, cancela direto
    if (!instance.subscriptionId) {
      await this.finalizeCancellation(instanceId);
      return { success: true, feeRequired: false };
    }

    // Se for o último mês, a taxa é zero (Regra de Negócio tratada no Billing)
    const { billingService } = await import("../billing/billing.service");
    const result = await billingService.cancelSubscription(instance.subscriptionId);

    if (result.pixCode) {
      return {
        success: true,
        feeRequired: true,
        pixCode: result.pixCode,
        pixImage: result.pixImage,
        pixExpiresAt: result.pixExpiresAt,
        amount: result.amount
      };
    }

    // Se o billingService cancelou direto (sem taxa), finalizamos aqui
    await this.finalizeCancellation(instanceId);
    return { success: true, feeRequired: false };
  },

  /**
   * Finaliza o cancelamento no banco de dados e envia notificação.
   */
  async finalizeCancellation(instanceId: string) {
    const instance = await contractRepository.findInstanceById(instanceId);
    if (!instance) throw new Error("Contrato não encontrado.");

    await contractRepository.updateInstance(instanceId, {
      status: "cancelled",
    });

    // 1. Cancel future classes
    await schedulingService.cancelFutureClassesForStudent(instance.userId);

    // 2. Deactivate user and clear pending cancellation info
    await userService.updateUser(instance.userId, { 
      isActive: false,
      deactivationReason: "cancelled",
      cancellationPending: false,
      cancellationPixCode: null,
      cancellationPixImage: null,
      cancellationAmount: null
    });

    // 2.1 Update subscription status if exists
    if (instance.subscriptionId) {
      await billingService.updateSubscription(instance.subscriptionId, { status: "cancelled" });
    }

    // 3. Send notification
    if (instance?.user?.email) {
      await communicationService.sendContractCancelledEmail(
        instance.user.email, 
        instance.user.name, 
        instance.template.name
      );
    }
  },

  /**
   * Realiza a renovação de um contrato.
   * Se isAuto for true, realiza a auto-assinatura reaproveitando os dados do anterior.
   */
  async renewContract(instanceId: string, isAuto: boolean = false) {
    const oldInstance = await contractRepository.findInstanceById(instanceId);
    if (!oldInstance) throw new Error("Contrato original não encontrado.");

    const studentId = oldInstance.userId;
    const oldSubscription = await billingService.getActiveSubscription(studentId);
    if (!oldSubscription) {
      throw new Error("Nenhuma assinatura ativa encontrada para renovação.");
    }

    // Débito em aberto bloqueia a renovação: ao encerrar a assinatura antiga,
    // as parcelas não pagas sairiam do fluxo de inadimplência.
    const unpaid = await billingService.getUnpaidInstallments(oldSubscription.id);
    if (unpaid.length > 0) {
      throw new Error("A assinatura atual tem parcelas em aberto; quite-as antes de renovar.");
    }

    // Toda renovação usa a versão mais recente do template.
    const template = await contractRepository.findActiveTemplateByType(
      oldInstance.template.type,
      oldInstance.template.region
    );
    if (!template) throw new Error("Nenhum template ativo encontrado para renovação.");
    const templateChanged = template.id !== oldInstance.templateId;

    const durationMonths = oldSubscription.plan?.durationMonths ?? oldInstance.durationMonths ?? 6;
    const now = new Date();
    // O novo ciclo começa no vencimento do contrato antigo, para a data de
    // renovação não andar. Contrato já vencido (renovação atrasada) começa hoje.
    const termStart =
      oldInstance.expiresAt && oldInstance.expiresAt > now ? oldInstance.expiresAt : now;
    const newInstanceId = crypto.randomUUID();

    // 1. Na automática, gera o documento assinado com o template novo antes de
    // mexer na cobrança: se falhar, nada muda. Mantém o responsável (menor de
    // idade) que assinou o contrato anterior.
    let signed: { finalContent: string; integrityHash: string; pdfPath: string } | null = null;
    if (isAuto) {
      const user = await userService.getUser(studentId);
      if (!user) throw new Error("Usuário associado ao contrato não encontrado.");
      const guardianData = typeof oldInstance.guardianData === "string"
        ? (JSON.parse(decrypt(oldInstance.guardianData)) as GuardianData)
        : undefined;
      signed = await this.buildSignedDocument({
        template,
        user,
        instanceId: newInstanceId,
        guardianData,
        durationMonths,
      });
    }

    // 2. Encerra a assinatura antiga e abre o novo ciclo de cobrança
    const newSubscription = await billingService.renewSubscription(oldSubscription.id, now, termStart);

    // 3. Marca o contrato antigo como expirado (está sendo substituído)
    await contractRepository.updateInstance(oldInstance.id, { status: "expired" });

    // 4. Cria a nova instância de contrato vinculada à nova assinatura
    const newInstance = await contractRepository.insertInstance({
      id: newInstanceId,
      templateId: template.id,
      userId: studentId,
      subscriptionId: newSubscription.id,
      parentInstanceId: oldInstance.id,
      status: signed ? "signed" : "pending",
      autoRenew: oldInstance.autoRenew,
      signedAt: signed ? now : null,
      // Sem expiresAt o cron nunca mais pegaria este contrato. A manual recebe
      // o prazo ao ser assinada (signContract).
      expiresAt: signed ? addMonths(termStart, durationMonths) : null,
      signedContent: signed?.finalContent ?? null,
      integrityHash: signed?.integrityHash ?? null,
      pdfUrl: signed?.pdfPath ?? null,
      guardianData: signed ? oldInstance.guardianData : null,
      durationMonths,
    });

    if (isAuto && oldInstance.user?.email) {
      await communicationService.sendContractRenewedEmail(
        oldInstance.user.email,
        oldInstance.user.name,
        template.name,
        true,
        oldInstance.user.locale === "en" ? "en" : "pt",
        templateChanged
          ? `${env.NEXT_PUBLIC_APP_URL.replace(/\/$/, "")}/hub/${oldInstance.template.type}/contract`
          : null
      );
    }

    return newInstance;
  },

  /**
   * Varre contratos assinados vencidos (cron diário).
   * - Se `autoRenew` estiver ligado, renova automaticamente (auto-assinatura).
   * - Caso contrário, apenas marca o contrato como "expired" para que o
   *   aluno/admin renove manualmente.
   */
  async processContractRenewals() {
    const now = new Date();
    const expiredInstances = await contractRepository.findExpiredSignedInstances(now);

    const result = { renewed: 0, renewedAhead: 0, markedExpired: 0, deferred: 0, failed: 0 };

    // Renovação adiantada: o contrato ainda vale, mas a 1ª parcela do próximo
    // ciclo vence em breve. Abrir o ciclo agora faz a cobrança sair no vencimento
    // certo, em vez de nascer atrasada depois que o contrato vencer.
    const upcoming = await contractRepository.findAutoRenewInstancesExpiringBetween(
      now,
      addDays(now, EARLY_RENEWAL_SCAN_DAYS)
    );
    for (const instance of upcoming) {
      try {
        const activeSub = await billingService.getActiveSubscription(instance.userId);
        if (!activeSub) continue;
        const installments = await billingService.getInstallmentsBySubscriptionId(activeSub.id);
        const open = installments.some((i) => i.status === "pending" || i.status === "overdue");
        if (open) continue;
        const lastDueDate = installments
          .filter((i) => i.status !== "cancelled")
          .reduce<Date | null>((latest, i) => (!latest || i.dueDate > latest ? i.dueDate : latest), null);
        if (!isEarlyRenewalWindow({ lastDueDate, dueDay: activeSub.dueDay, today: brtCivilDate(now) })) continue;

        await this.renewContract(instance.id, true);
        result.renewed++;
        result.renewedAhead++;
      } catch (error) {
        // Sem marcar como expirado: o contrato ainda vale e o caminho normal
        // (após o vencimento) tenta de novo.
        console.error(`[ContractService.processContractRenewals] Falha na renovação adiantada do contrato ${instance.id}:`, error);
        result.failed++;
      }
    }

    for (const instance of expiredInstances) {
      try {
        // Com parcelas em aberto o contrato fica como está: a inadimplência
        // segue na assinatura atual e a renovação sai no dia seguinte à quitação.
        const activeSub = instance.autoRenew
          ? await billingService.getActiveSubscription(instance.userId)
          : null;
        if (activeSub) {
          const unpaid = await billingService.getUnpaidInstallments(activeSub.id);
          if (unpaid.length > 0) {
            result.deferred++;
            continue;
          }
        }

        if (instance.autoRenew) {
          await this.renewContract(instance.id, true);
          result.renewed++;
        } else {
          await contractRepository.updateInstance(instance.id, { status: "expired" });
          result.markedExpired++;
        }
      } catch (error) {
        console.error(`[ContractService.processContractRenewals] Falha ao renovar contrato ${instance.id}:`, error);
        try {
          await contractRepository.updateInstance(instance.id, { status: "expired" });
        } catch (innerError) {
          console.error(`[ContractService.processContractRenewals] Falha ao marcar contrato ${instance.id} como expirado:`, innerError);
        }
        result.failed++;
      }
    }

    return result;
  },

  /**
   * Gera um buffer de PDF com selo de verificação digital.
   */
  async generatePDF(
    title: string, 
    content: string, 
    signeeName: string,
    verification?: { hash: string; url: string }
  ): Promise<Uint8Array> {
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    
    let page = pdfDoc.addPage();
    const { width, height } = page.getSize();
    const margin = 50;
    const maxWidth = width - (margin * 2);

    const fontSize = 11;
    const lineHeight = 15;

    // Helper to wrap text into lines safely
    const wrapText = (text: string, maxW: number, customFontSize = fontSize, customFont = font): string[] => {
      const words = text.trim().split(/\s+/);
      const wrapped: string[] = [];
      let currentLine = "";

      for (const word of words) {
        if (!currentLine) {
          currentLine = word;
          continue;
        }
        const testLine = `${currentLine} ${word}`;
        const textWidth = customFont.widthOfTextAtSize(testLine, customFontSize);
        if (textWidth > maxW) {
          wrapped.push(currentLine);
          currentLine = word;
        } else {
          currentLine = testLine;
        }
      }
      if (currentLine) {
        wrapped.push(currentLine);
      }
      return wrapped;
    };

    let currentY = height - 50;

    // Cabeçalho: Título (com quebra automática caso seja muito longo)
    const titleLines = wrapText(title.toUpperCase(), maxWidth, 14, boldFont);
    for (const titleLine of titleLines) {
      page.drawText(titleLine, {
        x: margin,
        y: currentY,
        size: 14,
        font: boldFont,
      });
      currentY -= 18;
    }
    currentY -= 6; // Spacing

    page.drawText(`Contratante: ${signeeName}`, {
      x: margin,
      y: currentY,
      size: 10,
      font,
    });
    currentY -= 15;

    page.drawText(`Assinado Digitalmente em: ${new Date().toLocaleString("pt-BR")} (UTC)`, {
      x: margin,
      y: currentY,
      size: 10,
      font,
    });
    currentY -= 30; // Gap before body

    // Limpa tags e entidades HTML do conteúdo do contrato para renderização pura
    const cleanedContent = cleanContractHtml(content);
    const paragraphs = cleanedContent.split("\n");

    for (const paragraph of paragraphs) {
      const trimmed = paragraph.trim();
      if (!trimmed) {
        // Espaço para quebra de página / margem do rodapé
        if (currentY < margin + 80) {
          page = pdfDoc.addPage([width, height]);
          currentY = height - margin;
        }
        currentY -= lineHeight;
        continue;
      }

      const wrappedLines = wrapText(trimmed, maxWidth);
      for (const line of wrappedLines) {
        if (currentY < margin + 80) { // Espaço reservado para o selo no rodapé
          page = pdfDoc.addPage([width, height]);
          currentY = height - margin;
        }
        
        page.drawText(line, {
          x: margin,
          y: currentY,
          size: fontSize,
          font,
        });
        currentY -= lineHeight;
      }
      // Espaçamento entre parágrafos
      currentY -= 5;
    }

    // Selo de Verificação Digital (Apenas na última página, garantindo que caiba sem overflow)
    if (verification) {
      const footerY = 40;
      const boxHeight = 75;
      
      // Desenha caixa do selo
      page.drawRectangle({
        x: margin - 10,
        y: footerY - 10,
        width: width - (margin * 2) + 20,
        height: boxHeight,
        color: rgb(0.96, 0.96, 0.98),
        borderWidth: 1,
        borderColor: rgb(0.85, 0.85, 0.9),
      });

      page.drawText("SELADO DIGITALMENTE — FLUENCY LAB", { 
        x: margin, 
        y: footerY + 50, 
        size: 8.5, 
        font: boldFont,
        color: rgb(0.1, 0.1, 0.15) 
      });

      page.drawText(`Integrity Hash: ${verification.hash}`, { 
        x: margin, 
        y: footerY + 38, 
        size: 7, 
        font,
        color: rgb(0.3, 0.3, 0.35) 
      });
      
      // Quebra e desenha o link de verificação
      const verificationLinkText = `Verificar autenticidade em: ${verification.url}`;
      const wrappedLinkLines = wrapText(verificationLinkText, maxWidth - 20, 7.5, font);
      let linkY = footerY + 24;
      for (const line of wrappedLinkLines) {
        page.drawText(line, {
          x: margin,
          y: linkY,
          size: 7.5,
          font,
          color: rgb(0.2, 0.2, 0.25)
        });
        linkY -= 10;
      }
    }

    return await pdfDoc.save();
  },

  /**
   * Valida publicamente a integridade de um contrato pelo hash.
   */
  async verifyContract(hash: string) {
    const instance = await contractRepository.findInstanceByIntegrityHash(hash);
    if (!instance) return { isValid: false };

    let signedBy = instance.user?.name;
    if (instance.guardianData) {
      try {
        const decryptedStr = decrypt(instance.guardianData as unknown as string);
        if (decryptedStr) {
          const guardian = JSON.parse(decryptedStr);
          if (guardian.name) {
            signedBy = `${guardian.name} (Responsável por ${instance.user?.name})`;
          }
        }
      } catch (e) {
        console.error("Failed to decrypt guardianData for verification:", e);
      }
    }

    return {
      isValid: true,
      contractName: instance.template.name,
      signedBy,
      signedAt: instance.signedAt,
      region: instance.template.region,
      status: instance.status,
      // Rota pública: o IP de quem assinou é dado pessoal e fica no servidor.
      audit: instance.signaturesMetadata.map((m: ContractSignatureMetadata) => ({
        timestamp: m.createdAt,
      })),
    };
  },

  /**
   * Busca contratos do usuário logado.
   */
  async getMyContracts(userId: string) {
    return contractRepository.findUserInstances(userId);
  },

  async prepareOnboardingContract(userId: string, region?: "BR" | "US") {
    // 1. Check if already has a pending one
    const instance = await contractRepository.findPendingOnboardingInstance(userId);
    
    // Get active subscription to link (both share the same validity)
    const subscription = await billingService.getActiveSubscription(userId);

    const user = await userService.getUser(userId);
    if (!user) throw new Error("Usuário não encontrado.");

    if (instance) {
      // If we found a pending instance, sync subscriptionId and durationMonths if missing
      const updates: Partial<ContractInstance> = {};
      if (!instance.subscriptionId && subscription) {
        updates.subscriptionId = subscription.id;
      }
      if (!instance.durationMonths) {
        updates.durationMonths = user.role === "teacher"
          ? (instance.template?.durationMonths ?? 6)
          : (subscription?.plan?.durationMonths ?? 6);
      }
      if (Object.keys(updates).length > 0) {
        await contractRepository.updateInstance(instance.id, updates);
        return contractRepository.findPendingOnboardingInstance(userId);
      }
      return instance;
    }

    // 2. Get active template based on user role
    const inferredRegion = region || (user.nationality === "foreign" ? "US" : "BR");

    const contractType = user.role === "teacher" ? "teacher" : "student";
    const template = await contractRepository.findActiveTemplateByType(contractType, inferredRegion);
    if (!template) throw new Error(`Template de contrato (${contractType}) de região ${inferredRegion} não encontrado.`);

    let durationMonths: number | null = null;
    if (contractType === "student") {
      durationMonths = subscription?.plan?.durationMonths ?? 6;
    } else {
      durationMonths = template.durationMonths ?? 6;
    }

    // 3. Create instance with the subscription link and duration
    await contractRepository.insertInstance({
      templateId: template.id,
      userId,
      subscriptionId: subscription?.id,
      status: "pending",
      durationMonths,
    });

    return contractRepository.findPendingOnboardingInstance(userId);
  },

  async getTeacherActiveContract(teacherId: string) {
    const contracts = await contractRepository.findUserInstances(teacherId);
    // Usually the most recent signed contract
    return contracts.find(c => c.status === "signed") || contracts[0] || null;
  },

  async getActiveContract(userId: string) {
    return contractRepository.findActiveContractByUserId(userId);
  },

  async getActiveContractsMap(): Promise<Record<string, boolean>> {
    const instances = await contractRepository.findAllActiveContracts();
    const map: Record<string, boolean> = {};
    for (const inst of instances) {
      map[inst.userId] = true;
    }
    return map;
  },

  async getLatestContract(userId: string) {
    const contracts = await contractRepository.findUserInstances(userId);
    if (contracts.length === 0) return null;
    
    // findUserInstances doesn't include template by default in the repo, 
    // but findInstanceById does. Let's use findInstanceById for the first one to get full data.
    return contractRepository.findInstanceById(contracts[0].id);
  },

  /**
   * Reenvia o e-mail com o contrato assinado (PDF) para o usuário.
   */
  async resendContractEmail(userId: string, instanceId: string) {
    const instance = await contractRepository.findInstanceById(instanceId);
    
    if (!instance) {
      throw new Error("Contrato não encontrado.");
    }
    
    if (instance.userId !== userId) {
      throw new Error("Sem permissão para acessar este contrato.");
    }

    if (!instance.pdfUrl) {
      throw new Error("Este contrato ainda não possui um arquivo PDF gerado.");
    }

    if (instance.status !== "signed") {
      throw new Error("Somente contratos assinados podem ser reenviados por e-mail.");
    }

    const user = await userService.getUser(userId);
    if (!user || !user.email) {
      throw new Error("Usuário ou e-mail não encontrado.");
    }

    const bucket = adminStorage.bucket(env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET);
    
    try {
      const file = bucket.file(instance.pdfUrl);
      const [pdfBuffer] = await file.download();

      await communicationService.sendContractSignedEmail(
        user.email,
        user.name,
        instance.template.name,
        new Uint8Array(pdfBuffer)
      );

      return { success: true };
    } catch (error) {
      console.error("[ContractService.resendContractEmail] Error:", error);
      throw new Error("Falha ao baixar PDF ou enviar e-mail. Tente novamente mais tarde.");
    }
  },

  async getContractBySubscriptionId(subscriptionId: string) {
    return contractRepository.findInstanceBySubscriptionId(subscriptionId);
  },

  async getUserContracts(userId: string) {
    return contractRepository.findUserInstances(userId);
  },

  async getAllTemplates() {
    return contractRepository.findAllTemplates();
  },

  async getAllInstances() {
    return contractRepository.findAllInstances();
  },

  async getSchoolSettings() {
    return contractRepository.getSchoolSettings();
  },

  /**
   * Dados da escola que aparecem no corpo do contrato, prontos para o cliente.
   *
   * Devolve apenas o que os placeholders `{{school.*}}` consomem — o CPF do
   * representante e o endereço completo não saem do servidor. O CNPJ vem
   * descriptografado, para que o preview mostre o mesmo número do documento
   * que será assinado.
   */
  async getContractSchoolInfo(): Promise<ContractSchoolInfo | null> {
    const settings = await contractRepository.getSchoolSettings();
    if (!settings) return null;

    return {
      name: settings.name,
      legalName: settings.legalName,
      taxId: settings.taxId.includes(":") ? decrypt(settings.taxId) : settings.taxId,
      representativeName: settings.representativeName,
    };
  },

  async updateSchoolSettings(id: string | undefined | null, data: Omit<SchoolSettings, "id" | "updatedAt">) {
    const existing = await contractRepository.getSchoolSettings();
    if (existing) {
      return contractRepository.updateSchoolSettings(existing.id, data);
    } else {
      return contractRepository.insertSchoolSettings(data);
    }
  },

  async activateTemplate(id: string) {
    const template = await contractRepository.findTemplateById(id);
    if (!template) {
      throw new Error("Template não encontrado.");
    }
    return contractRepository.activateTemplate(id, template.type, template.region);
  },

  async deleteTemplate(id: string) {
    const template = await contractRepository.findTemplateById(id);
    if (!template) {
      throw new Error("Template não encontrado.");
    }
    if (template.isActive) {
      throw new Error("Não é possível excluir um template ativo. Ative outra versão antes.");
    }
    const count = await contractRepository.countTemplateInstances(id);
    if (count > 0) {
      throw new Error("Não é possível excluir este template pois existem contratos associados a ele.");
    }
    return contractRepository.deleteTemplate(id);
  },
};

