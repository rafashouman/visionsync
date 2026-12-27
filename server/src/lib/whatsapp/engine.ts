import type { Db } from "mongodb"
import { randomUUID } from "node:crypto"
import { renderVariables } from "../quick-reply-vars"
import { atNine, canSend, localParts, renderMessage, type MessageKind } from "./policy"
import { getConnection, putJob, type Chat, type Job, type PilotContact } from "./store"
import { readReplyMedia, PreparationError } from "./media"
import { recordOutgoing } from "./inbox"

export async function generateBirthdays(db: Db, userId: string, now = new Date()) {
  const connection = await getConnection(db, userId)
  if (!connection?.config.enabled || !connection.config.birthday || connection.config.paused) return
  const today = localParts(now)
  // Preparada na virada do dia, mas só sai a partir das 9h de Brasília.
  const dueAt = new Date(Math.max(now.getTime(), atNine(today.day).getTime()))
  const contacts = db.collection<PilotContact>("contacts").find({ userId, birthDate: { $type: "date" } })
  let media: Awaited<ReturnType<typeof readReplyMedia>> | null = null
  for await (const contact of contacts) {
    if (!contact.birthDate || localParts(contact.birthDate).monthDay !== today.monthDay) continue
    if (await db.collection("wa_exclusions").findOne({ userId, phone: contact.phone })) continue
    if (connection.config.birthdayReplyId) media ??= await readReplyMedia(db, userId, connection.config.birthdayReplyId)
    await putJob(db, { userId, contactId: contact._id, phone: contact.phone, name: contact.name, kind: "birthday", text: media?.attachment.type === "AUDIO" ? "" : renderMessage(connection.config.birthdayText, contact.name), ...(media ? { attachment: media.attachment } : {}), dueAt, expiresAt: new Date(dueAt.getTime() + 24 * 3600000), eventAt: now, status: connection.config.automatic ? "queued" : "review", key: `birthday:${contact._id}:${today.year}` })
  }
}

type ReminderRow = { _id: string; userId: string; contactId: string; dueAt: Date; doneAt?: Date | null; autoSend?: boolean; scheduledMessage?: string | null; scheduledReplyId?: string | null }
/** Depois disto a mensagem da Agenda perde o sentido do horário: fica para a pessoa decidir. */
export const REMINDER_WINDOW_MS = 2 * 3600_000

/** Mensagens da Agenda marcadas para sair sozinhas. O lembrete é a fonte: adiar, concluir ou apagar não deixa envio para trás. */
export async function generateReminders(db: Db, userId: string, now = new Date()) {
  const connection = await getConnection(db, userId)
  if (!connection || !canSend(connection.config)) return
  const due = await db.collection<ReminderRow>("reminders").find({ userId, autoSend: true, doneAt: null, dueAt: { $lte: now, $gt: new Date(now.getTime() - REMINDER_WINDOW_MS) } }).sort({ dueAt: 1 }).limit(20).toArray()
  if (!due.length) return
  const owner = await db.collection<{ _id: string; name?: string | null }>("users").findOne({ _id: userId }, { projection: { name: 1 } })
  for (const reminder of due) {
    const key = `reminder:${reminder._id}:${reminder.dueAt.getTime()}`
    if (await db.collection<Job>("wa_jobs").findOne({ userId, key }, { projection: { _id: 1 } })) continue
    const contact = await db.collection<PilotContact>("contacts").findOne({ _id: reminder.contactId, userId })
    if (!contact) continue
    const base = { userId, contactId: contact._id, phone: contact.phone, name: contact.name, kind: "scheduled" as const, reminderId: reminder._id, dueAt: now, expiresAt: new Date(reminder.dueAt.getTime() + REMINDER_WINDOW_MS), eventAt: reminder.dueAt, approved: true, key }
    try {
      const media = reminder.scheduledReplyId ? await readReplyMedia(db, userId, reminder.scheduledReplyId) : null
      // Sem texto na Agenda, vale a legenda salva na biblioteca, como no envio assistido.
      const template = reminder.scheduledMessage?.trim() || media?.caption || ""
      const text = media?.attachment.type === "AUDIO" ? "" : renderVariables(template, { contactName: contact.name, contactPhone: contact.phone, myName: owner?.name, now })
      await putJob(db, { ...base, text, ...(media ? { attachment: media.attachment } : {}), status: "queued" })
    } catch (error) {
      if (!(error instanceof PreparationError)) throw error
      await putJob(db, { ...base, text: reminder.scheduledMessage ?? "", status: "canceled", reason: error.message })
    }
  }
}

export function isOptOut(text: string) {
  return /^(parar|sair|cancelar mensagens|nao quero receber|nao me envie mais)([.!\s]*)$/i.test(text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim())
}

/** Motivo para não enviar algo que mudou depois de entrar na fila; null quando continua valendo. */
async function outdated(db: Db, userId: string, job: Job) {
  if (job.reminderId) {
    const reminder = await db.collection<ReminderRow>("reminders").findOne({ _id: job.reminderId, userId })
    if (!reminder || reminder.doneAt || !reminder.autoSend || reminder.dueAt.getTime() !== job.eventAt.getTime()) return "Lembrete concluído ou alterado"
  }
  if (job.chargeId) {
    const charge = await db.collection<{ _id: string; status: string }>("charges").findOne({ _id: job.chargeId, userId } as object)
    if (charge?.status !== "PENDING") return "Cobrança já paga ou cancelada"
  }
  if (job.kind === "auto") {
    const chat = await db.collection<Chat>("wa_chats").findOne({ _id: `${userId}:${job.to ?? job.phone}` })
    if (chat?.lastHumanAt && chat.lastHumanAt >= job.eventAt) return "Você já respondeu"
  }
  return null
}

type Send = (phone: string, text: string, id: string, job: Job) => Promise<void>
/** Tenta transmitir uma mensagem. Devolve true quando tirou alguma da fila (enviada, cancelada ou incerta). */
export async function dispatchOne(db: Db, userId: string, workerId: string, send: Send, now = new Date(), only?: MessageKind): Promise<boolean> {
  const connection = await getConnection(db, userId)
  if (!connection || connection.workerId !== workerId || !connection.leaseUntil || connection.leaseUntil <= now || connection.state !== "connected" || !connection.desired) return false
  await db.collection<Job>("wa_jobs").updateMany({ userId, status: { $in: ["queued", "review"] }, expiresAt: { $lte: now } }, { $set: { status: "expired", updatedAt: now } })
  if (!connection.config.enabled || connection.config.paused) return false
  const jobs = db.collection<Job>("wa_jobs")
  const candidate = await jobs.findOne({ userId, status: "queued", dueAt: { $lte: now }, expiresAt: { $gt: now }, ...(only ? { kind: only } : {}) }, { sort: { dueAt: 1 } })
  if (!candidate) return false
  if (!canSend(connection.config)) return false
  const contact = await db.collection<PilotContact>("contacts").findOne({ _id: candidate.contactId, userId, phone: candidate.phone })
  const excluded = await db.collection("wa_exclusions").findOne({ userId, phone: candidate.phone })
  const disabledRule = candidate.kind === "birthday" ? !connection.config.birthday : candidate.kind === "quote" ? !connection.config.quote : candidate.kind === "after_sale" ? !connection.config.afterSale : candidate.kind === "auto" ? !connection.autoReply.enabled : false
  const staleQuote = candidate.kind === "quote" && (contact?.dealStage === "ganho" || contact?.dealStage === "perdido" || contact?.leadStatus === "sem_interesse" || (contact?.waLastAt && !contact.waLastFromMe && contact.waLastAt > candidate.eventAt))
  const reason = !contact || excluded || disabledRule || staleQuote ? "Contato ou regra não elegível" : await outdated(db, userId, candidate)
  if (reason) {
    await jobs.updateOne({ _id: candidate._id, userId, status: "queued" }, { $set: { status: "canceled", reason, updatedAt: now } })
    return true
  }
  if (!connection.config.automatic && !candidate.approved) {
    await jobs.updateOne({ _id: candidate._id, userId, status: "queued" }, { $set: { status: "review", updatedAt: now } })
    return true
  }
  const messageId = randomUUID().replaceAll("-", "").toUpperCase()
  const claimed = await jobs.findOneAndUpdate({ _id: candidate._id, userId, status: "queued" }, { $set: { status: "sending", messageId, attemptedAt: now, updatedAt: now } }, { returnDocument: "after" })
  if (!claimed) return true
  // Recheck mutable controls after claiming, before crossing the transport boundary.
  const latest = await getConnection(db, userId)
  const nowExcluded = await db.collection("wa_exclusions").findOne({ userId, phone: claimed.phone })
  if (!latest || latest.workerId !== workerId || !latest.leaseUntil || latest.leaseUntil <= now || latest.state !== "connected" || !latest.desired || nowExcluded || (!latest.config.automatic && !claimed.approved) || !canSend(latest.config)) {
    await jobs.updateOne({ _id: claimed._id, userId, status: "sending" }, { $set: { status: "queued", updatedAt: new Date() }, $unset: { attemptedAt: "", messageId: "" } })
    return false
  }
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([send(claimed.phone, claimed.text, messageId, claimed), new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("timeout")), 20000) })])
    await jobs.updateOne({ _id: claimed._id, userId, status: "sending" }, { $set: { status: "submitted", updatedAt: new Date() } })
  } catch (error) {
    // A network error may happen after delivery. Never retry automatically.
    await jobs.updateOne({ _id: claimed._id, userId, status: "sending" }, { $set: { status: error instanceof PreparationError ? "canceled" : "uncertain", reason: error instanceof PreparationError ? error.message : "Confira a conversa antes de agendar outro envio", updatedAt: new Date() } })
    return true
  } finally { if (timeout) clearTimeout(timeout) }
  if (claimed.reminderId) await db.collection<ReminderRow>("reminders").updateOne({ _id: claimed.reminderId, userId, doneAt: null }, { $set: { doneAt: now } })
  // Resposta rápida enviada pela pessoa vale como atendimento; as mensagens programadas, não.
  if (claimed.kind === "quick") await recordOutgoing(db, userId, claimed.phone, now)
  return true
}
