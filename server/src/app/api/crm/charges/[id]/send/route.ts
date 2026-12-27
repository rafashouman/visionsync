import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { prisma } from "@/lib/prisma"
import { getAuthUser } from "@/lib/crm-auth"
import { buildChargeMessage } from "@/lib/charge-message"
import { isExcluded } from "@/lib/whatsapp/inbox"
import { connectorReady, ensureWhatsappIndexes, getConnection, putJob, whatsappDb, type Job } from "@/lib/whatsapp/store"

export const runtime = "nodejs"
const REPEAT_MS = 10 * 60_000

// POST /api/crm/charges/[id]/send -> envia a mensagem de cobrança pela conexão do servidor.
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const user = await getAuthUser(req)
  if (!user) return NextResponse.json({ error: "Não autorizado" }, { status: 401 })
  const parsed = z.object({ requestId: z.string().uuid() }).strict().safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "Pedido inválido" }, { status: 400 })
  const { id } = await ctx.params
  const charge = await prisma.charge.findFirst({ where: { id, userId: user.id }, include: { contact: { select: { id: true, name: true, phone: true } } } })
  if (!charge) return NextResponse.json({ error: "Cobrança não encontrada" }, { status: 404 })
  if (charge.status !== "PENDING") return NextResponse.json({ error: "Esta cobrança já foi paga ou cancelada." }, { status: 409 })
  try {
    const db = await whatsappDb()
    if (!connectorReady(await getConnection(db, user.id))) return NextResponse.json({ error: "Conecte o WhatsApp e libere os envios em WhatsApp e envios." }, { status: 409 })
    if (await isExcluded(db, user.id, charge.contact.phone)) return NextResponse.json({ error: "Este contato está bloqueado para envios." }, { status: 409 })
    await ensureWhatsappIndexes(db)
    const now = new Date()
    const key = `charge:${parsed.data.requestId}`
    const recent = await db.collection<Job>("wa_jobs").findOne({ userId: user.id, chargeId: charge.id, key: { $ne: key }, status: { $nin: ["canceled", "expired"] }, createdAt: { $gt: new Date(now.getTime() - REPEAT_MS) } })
    if (recent) return NextResponse.json({ error: "Esta cobrança já foi enviada há poucos minutos. Confira a conversa." }, { status: 409 })
    const text = buildChargeMessage({
      name: charge.contact.name, amount: charge.amountMinor != null ? charge.amountMinor / 100 : charge.amount,
      dueDate: charge.dueDate.toISOString(), description: charge.description, paymentLink: charge.paymentLink,
    })
    await putJob(db, { userId: user.id, contactId: charge.contact.id, phone: charge.contact.phone, name: charge.contact.name, kind: "charge", chargeId: charge.id, text, dueAt: now, expiresAt: new Date(now.getTime() + REPEAT_MS), eventAt: now, status: "queued", approved: true, key })
    return NextResponse.json({ queued: true }, { status: 202 })
  } catch (error) { console.error("[charge send]", error); return NextResponse.json({ error: "Não foi possível preparar o envio." }, { status: 503 }) }
}
