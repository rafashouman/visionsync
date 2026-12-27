import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { prisma } from "@/lib/prisma"
import { getAuthUser } from "@/lib/crm-auth"
import { listReminders } from "@/lib/reminders"
import { readReplyMedia, PreparationError } from "@/lib/whatsapp/media"
import { getConnection, whatsappDb } from "@/lib/whatsapp/store"

// GET /api/crm/reminders?contactId=...&status=abertos|feitos
export async function GET(req: NextRequest) {
  const user = await getAuthUser(req)
  if (!user) return NextResponse.json({ error: "Não autorizado" }, { status: 401 })
  const sp = new URL(req.url).searchParams
  return NextResponse.json(
    await listReminders(user.id, { contactId: sp.get("contactId") || undefined, done: sp.get("status") === "feitos" })
  )
}

const schema = z.object({
  contactId: z.string().min(1),
  text: z.string().trim().min(1, "Escreva o lembrete").max(300, "O lembrete passou de 300 caracteres"),
  scheduledMessage: z.string().trim().max(2000, "A mensagem agendada passou de 2000 caracteres").nullable().optional(),
  dueAt: z.string().min(1, "Informe quando"),
  scheduledReplyId: z.string().min(1).max(100).nullable().optional(),
  autoSend: z.boolean().optional(), // o servidor envia no horário, sem clique
})

// POST /api/crm/reminders -> cria um lembrete pra uma cliente.
export async function POST(req: NextRequest) {
  const user = await getAuthUser(req)
  if (!user) return NextResponse.json({ error: "Não autorizado" }, { status: 401 })

  const parsed = schema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dados inválidos" }, { status: 400 })

  const due = new Date(parsed.data.dueAt)
  if (Number.isNaN(due.getTime())) return NextResponse.json({ error: "Data inválida" }, { status: 400 })

  const contact = await prisma.contact.findFirst({ where: { id: parsed.data.contactId, userId: user.id }, select: { id: true } })
  if (!contact) return NextResponse.json({ error: "Contato não encontrado" }, { status: 404 })
  if (parsed.data.scheduledReplyId) {
    try { const media = await readReplyMedia(await whatsappDb(), user.id, parsed.data.scheduledReplyId); if (media.attachment.type === "AUDIO" && parsed.data.scheduledMessage?.trim()) return NextResponse.json({ error: "Áudio não aceita legenda. Agende o texto em outra mensagem." }, { status: 400 }) }
    catch (error) { return NextResponse.json({ error: error instanceof PreparationError ? error.message : "Anexo indisponível." }, { status: 400 }) }
  }

  if (parsed.data.autoSend) {
    if (!parsed.data.scheduledMessage && !parsed.data.scheduledReplyId) return NextResponse.json({ error: "Escreva a mensagem ou escolha um anexo para enviar no horário." }, { status: 400 })
    if (due.getTime() <= Date.now()) return NextResponse.json({ error: "Escolha um horário no futuro para o envio automático." }, { status: 400 })
    const connection = await getConnection(await whatsappDb(), user.id)
    if (!connection?.desired || !connection.config.enabled) return NextResponse.json({ error: "Conecte o WhatsApp em WhatsApp e envios antes de usar o envio automático." }, { status: 409 })
  }

  const r = await prisma.reminder.create({
    data: {
      userId: user.id,
      contactId: contact.id,
      text: parsed.data.text,
      scheduledMessage: parsed.data.scheduledMessage || null,
      scheduledReplyId: parsed.data.scheduledReplyId || null,
      autoSend: parsed.data.autoSend ?? false,
      dueAt: due,
      doneAt: null,
    },
  })
  await prisma.contact.update({ where: { id: contact.id }, data: { lastActivityAt: new Date() } })
  return NextResponse.json({ id: r.id }, { status: 201 })
}
