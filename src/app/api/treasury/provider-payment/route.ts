import { monetaryJson, positiveDecimal } from "@/lib/monetary";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireAuth } from "@/lib/session";
import { TreasuryError } from "@/lib/manual-treasury";
import { nextOperationNumber } from "@/lib/distributed-sale";
import { logAudit } from "@/lib/audit";
import { can } from "@/lib/permissions";
import { AccountingPeriodError, assertOpenAccountingPeriod, lockAccountingWrites } from "@/lib/accounting-period";
import { dateOnlyRange } from "@/lib/agency-time";

export const dynamic = "force-dynamic";

// Pago directo a un proveedor en la misma moneda de su Debe: sale 1 a 1 de la caja de esa moneda,
// sin cotización (a diferencia de "Pagar a proveedor con USDT", pensado para cuando el Debe está
// en otra moneda distinta al USDT que se compra en la grilla diaria).
export async function POST(req: NextRequest) {
  try {
    const user = await requireAuth();
    if (!user) return NextResponse.json({ error: "No autenticado" }, { status: 401 });
    if (!can(user, "treasury.write"))
      return NextResponse.json({ error: "No tenés permiso para pagarle a un proveedor." }, { status: 403 });

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Los datos de la solicitud no son válidos." }, { status: 400 });
    }

    const input = body as Record<string, unknown> | null;
    if (!input || typeof input !== "object") {
      throw new TreasuryError("Datos no válidos.");
    }

    const providerId = typeof input.providerId === "string" ? input.providerId.trim() : "";
    const currencyId = typeof input.currencyId === "string" ? input.currencyId.trim() : "";
    const amount = positiveDecimal(input.amount);
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";

    if (!providerId) throw new TreasuryError("Seleccioná el proveedor.");
    if (!currencyId) throw new TreasuryError("Elegí la moneda del pago.");
    if (!amount) throw new TreasuryError("El importe debe ser mayor a cero.");

    const result = await prisma.$transaction(async (tx) => {
      await lockAccountingWrites(tx);
      const now = new Date();
      await assertOpenAccountingPeriod(tx, dateOnlyRange("today", now).gte);

      const [provider, currency, boxRow] = await Promise.all([
        tx.contact.findFirst({ where: { id: providerId, deletedAt: null, isProvider: true } }),
        tx.currency.findFirst({ where: { id: currencyId, isActive: true } }),
        tx.treasuryAccount.findFirst({
          where: { currencyId, type: "CASH", isActive: true },
          include: { currency: true },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        }),
      ]);
      if (!provider) throw new TreasuryError("Proveedor no encontrado.");
      if (!currency) throw new TreasuryError("La moneda no existe o está inactiva.");
      if (!boxRow) throw new TreasuryError("No hay una caja activa en esa moneda.");
      if (amount.decimalPlaces() > currency.decimals) throw new TreasuryError("El importe debe respetar los decimales de la moneda.");

      const account = await tx.account.findUnique({ where: { contactId_currencyId: { contactId: providerId, currencyId } } });
      if (!account || account.balance.lt(amount)) {
        throw new TreasuryError("La deuda de este proveedor en esta moneda es menor a lo que querés pagar.");
      }

      const updatedBoxCount = await tx.treasuryAccount.updateMany({
        where: { id: boxRow.id, isActive: true, balance: { gte: amount } },
        data: { balance: { decrement: amount } },
      });
      if (updatedBoxCount.count !== 1) {
        throw new TreasuryError("La caja de esa moneda no tiene saldo suficiente para este pago.", 409);
      }

      const opNumber = await nextOperationNumber(tx);
      const concept = `Pago a proveedor (${provider.name} ${provider.lastname ?? ""})`.trim();

      const operation = await tx.operation.create({
        data: {
          operationNumber: opNumber,
          type: "PROVIDER_PAYMENT",
          providerId,
          originCurrencyId: currencyId,
          destCurrencyId: currencyId,
          originAmount: amount,
          destAmount: amount,
          exchangeRate: 1,
          operationDate: now,
          isPaid: true,
          providerIsPaid: true,
          state: "COMPLETED",
          observations: reason || concept,
        },
      });

      const updatedAccount = await tx.account.update({ where: { id: account.id }, data: { balance: { decrement: amount } } });
      const transaction = await tx.transaction.create({
        data: {
          accountId: account.id, operationId: operation.id, debit: amount, credit: 0,
          balance: updatedAccount.balance, concept: `Pago a proveedor (Op: ${opNumber})`,
          observations: reason || undefined, date: now,
        },
      });

      const [treasuryMovement, updatedBox] = await Promise.all([
        tx.treasuryMovement.create({
          data: {
            treasuryAccountId: boxRow.id, operationId: operation.id, type: "EXPENSE", amount,
            concept, observations: reason || undefined,
          },
          include: { account: { include: { currency: true } }, operation: { select: { operationNumber: true } } },
        }),
        tx.treasuryAccount.findUniqueOrThrow({ where: { id: boxRow.id }, include: { currency: true } }),
      ]);

      await logAudit({
        userId: user.id,
        action: "CREATE",
        entity: "ProviderPayment",
        entityId: operation.id,
        newValues: JSON.stringify(monetaryJson({ providerId, currencyId, amount, reason,
          accountBalanceAfter: updatedAccount.balance, boxBalanceAfter: updatedBox.balance })),
      }, tx);

      return { operation, account: updatedAccount, transaction, treasuryMovement, box: updatedBox };
    }, { maxWait: 10000, timeout: 30000 });

    return NextResponse.json(monetaryJson(result), { status: 201 });
  } catch (error) {
    if (error instanceof AccountingPeriodError) return NextResponse.json({ error: error.message }, { status: 400 });
    if (error instanceof TreasuryError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error("Provider payment error:", error);
    return NextResponse.json({ error: "No se pudo registrar el pago al proveedor." }, { status: 500 });
  }
}
