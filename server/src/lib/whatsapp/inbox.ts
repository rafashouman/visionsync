import type { Db } from "mongodb"
import { randomUUID } from "node:crypto"
import { usableContactName } from "../contact-name"
import { phoneVariants } from "../phone"
import { composeReply, planReply, reaches } from "./auto-reply"
import { getConnection, putJob, type Chat, type Job, type PilotContact } from "./store"

const VALID_PHONE = /^[1-9]\d{9,14}$/
/** Mensagem mais velha que isto não recebe resposta automática (servidor voltando de uma queda). */
export const REPLY_WINDOW_MS = 10 * 60_000
/** A mesma resposta por palavra-chave não se repete para o contato neste intervalo. Também encerra laços entre dois robôs. */
const RULE_REPEAT_MS = 6 * 3600_000

/* ───────────── Leitura do evento do WhatsApp ───────────── */

type Content = Record<string, unknown> | null | undefined
/** Editar, apagar, votar e fixar chegam como mensagem, mas não são o cliente falando. */
const SYSTEM = new Set(["protocolMessage", "senderKeyDistributionMessage", "pollUpdateMessage", "keepInChatMessage", "pinInChatMessage", "encEventResponseMessage", "deviceSentMessage"])
const REACTIONS = new Set(["reactionMessage", "encReactionMessage"])

/** Recebe o conteúdo já sem os envelopes de mensagem temporária e visualização única. */
export function readContent(content: Content): { type: "message" | "reaction" | "system" | "empty"; text: string } {
  const keys = Object.keys(content ?? {}).filter(key => (content as Record<string, unknown>)[key] != null && (key === "conversation" || key.endsWith("Message")))
  const key = keys.find(item => !SYSTEM.has(item))
  if (!key) return { type: keys.length ? "system" : "empty", text: "" }
  if (REACTIONS.has(key)) return { type: "reaction", text: "" }
  const value = (content as Record<string, unknown>)[key]
  if (typeof value === "string") return { type: "message", text: value }
  const body = value as { text?: unknown; caption?: unknown }
  return { type: "message", text: typeof body.text === "string" ? body.text : typeof body.caption === "string" ? body.caption : "" }
}

/** Telefone da outra pessoa na conversa. Nunca devolve o próprio número nem grupos, listas e canais. */
export async function resolvePhone(key: { remoteJid?: string | null; remoteJidAlt?: string | null }, ownPhone: string, phoneForLid: (lid: string) => Promise<string | null | undefined>) {
  const digits = (jid: string | null | undefined) => {
    const phone = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(jid ?? "")?.[1] ?? ""
    return VALID_PHONE.test(phone) && phone !== ownPhone ? phone : ""
  }
  if (!/@(s\.whatsapp\.net|lid)$/.test(key.remoteJid ?? "")) return ""
  // Em mensagens enviadas de outro aparelho, o endereço alternativo pode ser o do remetente: o da conversa vem primeiro.
  if (!key.remoteJid!.endsWith("@lid")) return digits(key.remoteJid)
  return digits(await phoneForLid(key.remoteJid!)) || digits(key.remoteJidAlt)
}

/* ───────────── Contato e conversa ───────────── */

/** Confere também a forma sem o nono dígito. O cadastro exato tem preferência. */
export async function findChatContact(db: Db, userId: string, phone: string) {
  const rows = await db.collection<PilotContact>("contacts").find({ userId, phone: { $in: phoneVariants(phone) } }).toArray()
  return rows.find(row => row.phone === phone) ?? rows[0] ?? null
}

const chatId = (userId: string, phone: string) => `${userId}:${phone}`

/** Número que o WhatsApp usa para esta pessoa, quando ela já escreveu. */
export async function deliveryPhone(db: Db, userId: string, phone: string) {
  const chat = await db.collection<Chat>("wa_chats").findOne({ _id: { $in: phoneVariants(phone).map(item => chatId(userId, item)) }, lastInboundAt: { $type: "date" } }, { sort: { lastInboundAt: -1 } })
  return chat?.phone ?? phone
}

export async function isExcluded(db: Db, userId: string, phone: string) {
  return !!await db.collection("wa_exclusions").findOne({ userId, phone: { $in: phoneVariants(phone) } })
}

export async function recordIncoming(db: Db, userId: string, phone: string, at: Date, optOut: boolean, reaction = false) {
  // Only metadata is persisted; message bodies and chat history are not imported.
  if (!reaction) await db.collection<PilotContact>("contacts").updateOne({ userId, phone, $or: [{ waLastAt: { $lt: at } }, { waLastAt: null }, { waLastAt: { $exists: false } }] }, { $set: { waLastAt: at, waLastFromMe: false } })
  if (optOut) await db.collection<{ userId: string; phone: string }>("wa_exclusions").updateOne({ userId, phone }, { $set: { userId, phone } }, { upsert: true })
  await db.collection<Job>("wa_jobs").updateMany({ userId, phone, status: { $in: ["review", "queued"] }, eventAt: { $lte: at }, ...(optOut ? {} : { kind: "quote" }) }, { $set: { status: "canceled", reason: optOut ? "Contato pediu para parar" : "Cliente respondeu", updatedAt: new Date() } })
}

/** Uma pessoa respondeu (celular, WhatsApp Web ou envio imediato do CRM): deixa de esperar e o robô silencia. */
export async function recordOutgoing(db: Db, userId: string, phone: string, at: Date) {
  const contact = await findChatContact(db, userId, phone)
  const connection = await getConnection(db, userId)
  // Conversa fora do CRM só é lembrada quando o robô pode falar com números novos.
  if (!contact && !(connection && reaches(connection.autoReply, phone, false))) return
  await db.collection<Chat>("wa_chats").updateOne({ _id: chatId(userId, phone) }, { $max: { lastHumanAt: at }, $set: { updatedAt: new Date() }, $setOnInsert: { userId, phone } }, { upsert: true })
  if (!contact) return
  await db.collection<PilotContact>("contacts").updateOne({ _id: contact._id, userId, $or: [{ waLastAt: { $lte: at } }, { waLastAt: null }, { waLastAt: { $exists: false } }] }, { $set: { waLastAt: at, waLastFromMe: true, waUnread: 0 } })
  await db.collection<Job>("wa_jobs").updateMany({ userId, phone: contact.phone, kind: "auto", status: "queued", eventAt: { $lte: at } }, { $set: { status: "canceled", reason: "Você já respondeu", updatedAt: new Date() } })
}

async function registerLead(db: Db, userId: string, phone: string, pushName: string | null | undefined, at: Date) {
  const now = new Date()
  // Mesmos valores iniciais do modelo Contact. O índice único por conta/telefone resolve mensagens simultâneas.
  const lead = {
    _id: randomUUID(), userId, phone, name: usableContactName(pushName) || phone, source: null,
    lifecycleStage: "lead", leadStatus: "novo", waUnread: 0, waArchived: false,
    waLastAt: null, lastActivityAt: at, createdAt: now, updatedAt: now,
  }
  try { await db.collection<PilotContact>("contacts").updateOne({ userId, phone }, { $setOnInsert: lead }, { upsert: true }) }
  catch (error) { if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error }
  return db.collection<PilotContact>("contacts").findOne({ userId, phone })
}

/* ───────────── Mensagem recebida ───────────── */

export type Incoming = { id: string; phone: string; at: Date; text: string; type: "message" | "reaction" | "empty"; pushName?: string | null; optOut: boolean }

/** Registra a mensagem recebida e, quando couber, deixa uma resposta automática pronta na fila. Devolve true se preparou uma. */
export async function handleIncoming(db: Db, userId: string, message: Incoming, now = new Date()) {
  const connection = await getConnection(db, userId)
  const auto = connection?.autoReply
  let contact: PilotContact | null = await findChatContact(db, userId, message.phone)
  const active = !!auto && reaches(auto, message.phone, !!contact)
  let isNew = false
  if (message.type === "message") {
    if (contact || active) {
      const before = await db.collection<Chat>("wa_chats").findOneAndUpdate({ _id: chatId(userId, message.phone) }, { $max: { lastInboundAt: message.at }, $set: { updatedAt: now }, $setOnInsert: { userId, phone: message.phone } }, { upsert: true, returnDocument: "before" })
      // Número de teste já cadastrado também recebe as boas-vindas: é para isso que o teste serve.
      isNew = !before && (!contact || auto?.audience === "test")
    }
    // Quem pede para parar no primeiro contato não vira lead.
    if (!contact && active && !message.optOut) contact = await registerLead(db, userId, message.phone, message.pushName, message.at)
  }
  if (!contact) return false
  await recordIncoming(db, userId, contact.phone, message.at, message.optOut, message.type === "reaction")
  if (!active || message.type !== "message" || message.optOut || now.getTime() - message.at.getTime() > REPLY_WINDOW_MS) return false
  if (await isExcluded(db, userId, contact.phone)) return false

  const chats = db.collection<Chat>("wa_chats")
  const _id = chatId(userId, message.phone)
  const chat = await chats.findOne({ _id })
  if (chat?.lastHumanAt && message.at.getTime() - chat.lastHumanAt.getTime() < auto.humanPauseMinutes * 60_000) return false

  const plan = planReply(auto, { text: message.text, at: message.at, isNew })
  // Cada parte é reservada com uma escrita condicional: mensagens simultâneas não geram avisos repetidos.
  if (plan.away) {
    const closedSince = new Date((Math.floor(message.at.getTime() / 60_000) - plan.closedMinutes) * 60_000)
    plan.away = (await chats.updateOne({ _id, $or: [{ lastAwayAt: { $exists: false } }, { lastAwayAt: { $lt: closedSince } }] }, { $set: { lastAwayAt: message.at } })).modifiedCount === 1
  }
  if (plan.rule) {
    const field = `ruleAt.${plan.rule.id}`
    const claimed = await chats.updateOne({ _id, $or: [{ [field]: { $exists: false } }, { [field]: { $lt: new Date(message.at.getTime() - RULE_REPEAT_MS) } }] }, { $set: { [field]: message.at } })
    if (claimed.modifiedCount !== 1) plan.rule = null
  }
  const owner = await db.collection<{ _id: string; name?: string | null }>("users").findOne({ _id: userId }, { projection: { name: 1 } })
  const text = composeReply(auto, plan, { contactName: contact.name, contactPhone: contact.phone, myName: owner?.name, now })
  if (!text) return false
  await putJob(db, {
    userId, contactId: contact._id, phone: contact.phone, to: message.phone, name: contact.name, kind: "auto", text,
    dueAt: now, expiresAt: new Date(message.at.getTime() + REPLY_WINDOW_MS), eventAt: message.at,
    // Ligar as respostas automáticas já é a autorização: a revisão individual não se aplica.
    status: "queued", approved: true, key: `auto:${message.id}`,
  })
  return true
}

/** A pessoa assume um envio da Agenda. Devolve false quando a mensagem deste horário já saiu ou pode ter saído. */
export async function takeOverReminder(db: Db, userId: string, reminderId: string, dueAt: Date) {
  const jobs = db.collection<Job>("wa_jobs")
  await jobs.updateMany({ userId, reminderId, status: { $in: ["queued", "review"] } }, { $set: { status: "canceled", reason: "Enviada à mão", updatedAt: new Date() } })
  return !await jobs.findOne({ userId, reminderId, eventAt: dueAt, status: { $nin: ["canceled", "expired"] } })
}
