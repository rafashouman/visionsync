import "dotenv/config"
import type { WASocket } from "@whiskeysockets/baileys"
import pino from "pino"
import { randomUUID } from "node:crypto"
import { encryptSecret } from "../src/lib/crypto"
import { mongoAuthState } from "../src/lib/whatsapp/auth-store"
import { whatsappDb, ensureWhatsappIndexes, type Connection, type Job } from "../src/lib/whatsapp/store"
import { dispatchOne, generateBirthdays, generateReminders, isOptOut } from "../src/lib/whatsapp/engine"
import { deliveryPhone, handleIncoming, readContent, recordOutgoing, resolvePhone } from "../src/lib/whatsapp/inbox"
import { outgoingContent } from "../src/lib/whatsapp/media"

async function main() {
const { default: makeWASocket, DisconnectReason, jidNormalizedUser, normalizeMessageContent, proto } = await import("@whiskeysockets/baileys")
const workerId = randomUUID()
const logger = pino({ level: "silent" })
const sessions = new Map<string, { socket: WASocket; command: string; retryAt: number; closed: boolean; readyAt: number; inbound: Set<Promise<unknown>>; answering: boolean }>()
const steps = new Map<string, Promise<void>>()
const birthdaysAt = new Map<string, number>()
let running = true
const db = await whatsappDb()
await ensureWhatsappIndexes(db)
if (!process.env.NEXTAUTH_SECRET) throw new Error("Configure NEXTAUTH_SECRET antes de iniciar o conector.")
const connections = db.collection<Connection>("wa_connections")
const jobs = db.collection<Job>("wa_jobs")

async function connect(connection: Connection) {
  const userId = connection._id
  const { state, saveCreds } = await mongoAuthState(db, userId)
  const socket = makeWASocket({ auth: state, logger, markOnlineOnConnect: false, syncFullHistory: false, shouldSyncHistoryMessage: () => false, getMessage: async () => undefined })
  const entry = { socket, command: connection.command, retryAt: 0, closed: false, readyAt: Number.POSITIVE_INFINITY, inbound: new Set<Promise<unknown>>(), answering: false }
  sessions.set(userId, entry)
  const owned = { _id: userId, workerId, command: connection.command }
  const handle = (task: Promise<unknown>) => task.catch(() => {
    console.error("Falha no evento do conector; conexão interrompida para recuperação.")
    if (sessions.get(userId) === entry) { entry.closed = true; entry.retryAt = Date.now() + 15000; socket.end(new Error("event persistence failed")) }
  })
  socket.ev.on("creds.update", () => { if (sessions.get(userId) === entry) void handle(saveCreds()) })
  socket.ev.on("connection.update", update => { void handle((async () => {
    if (sessions.get(userId) !== entry) return
    if (update.qr) await connections.updateOne(owned, { $set: { qrEncrypted: encryptSecret(update.qr), qrUntil: new Date(Date.now() + 45000), state: "pairing" } })
    if (update.connection === "open") {
      await connections.updateOne(owned, { $set: { state: "syncing", phone: jidNormalizedUser(socket.user?.id ?? "").split("@")[0], qrEncrypted: null } })
      console.log("Sessão WhatsApp conectada. Envios seguem os controles do CRM.")
    }
    if (update.receivedPendingNotifications) {
      entry.readyAt = Date.now() + 15000
      await connections.updateOne(owned, { $set: { state: "syncing" } })
    }
    if (update.connection === "close") {
      entry.closed = true
      const error = update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
      const code = error?.output?.statusCode
      const revoked = code === DisconnectReason.loggedOut || code === DisconnectReason.badSession
      const conflict = code === DisconnectReason.connectionReplaced
      entry.retryAt = Date.now() + 15000
      await connections.updateOne(owned, { $set: { state: revoked ? "logged_out" : conflict ? "conflict" : "reconnecting", qrEncrypted: null, ...((revoked || conflict) ? { desired: false, "config.paused": true } : {}) } })
      if (revoked) await db.collection("wa_auth").deleteMany({ userId })
    }
  })()) })
  socket.ev.on("messages.upsert", event => { const task = handle((async () => {
    // "append" traz o que chegou enquanto o serviço estava fora e os envios deste próprio processo.
    if (sessions.get(userId) !== entry) return
    const active = await connections.findOne({ ...owned, desired: true, leaseUntil: { $gt: new Date() } })
    if (!active) return
    const ownPhone = jidNormalizedUser(socket.user?.id ?? "").split("@")[0]
    for (const message of event.messages) {
      const phone = await resolvePhone(message.key, ownPhone, lid => socket.signalRepository.lidMapping.getPNForLID(lid))
      const seconds = Number(message.messageTimestamp)
      const content = readContent(normalizeMessageContent(message.message) as Record<string, unknown> | undefined)
      if (!phone || !message.key.id || !Number.isFinite(seconds) || content.type === "system") continue
      const at = new Date(seconds * 1000)
      if (message.key.fromMe) {
        // Reagir à mensagem não é responder: o cliente continua esperando.
        if (content.type === "reaction") continue
        if (!await jobs.findOne({ userId, messageId: message.key.id }, { projection: { _id: 1 } })) await recordOutgoing(db, userId, phone, at)
      } else await handleIncoming(db, userId, { id: message.key.id, phone, at, text: content.text, type: content.type, pushName: message.pushName, optOut: isOptOut(content.text) })
    }
  })()); entry.inbound.add(task); void task.finally(() => { entry.inbound.delete(task); void answer(userId) }) })
  socket.ev.on("messages.update", updates => { void handle((async () => {
    for (const { key, update } of updates) {
      if (!key.fromMe || !key.id || update.status == null) continue
      const status = update.status >= proto.WebMessageInfo.Status.READ ? "read" : update.status >= proto.WebMessageInfo.Status.DELIVERY_ACK ? "delivered" : null
      if (status) await jobs.updateOne({ userId, messageId: key.id, status: { $in: status === "read" ? ["sending", "submitted", "uncertain", "delivered"] : ["sending", "submitted", "uncertain"] } }, { $set: { status, updatedAt: new Date() } })
    }
  })()) })
}

function transmit(userId: string, socket: WASocket) {
  return async (phone: string, text: string, messageId: string, job: Job) => {
    const content = await outgoingContent(db, userId, { ...job, text })
    const to = job.to ?? await deliveryPhone(db, userId, phone)
    const result = await socket.sendMessage(`${to}@s.whatsapp.net`, content, { messageId })
    if (!result?.key.id) throw new Error("No message acknowledgement")
  }
}

/** Respostas automáticas saem logo que a mensagem chega, sem esperar a volta da fila geral. */
async function answer(userId: string) {
  const entry = sessions.get(userId)
  if (!entry || entry.closed || entry.answering) return
  entry.answering = true
  try { while (sessions.get(userId) === entry && !entry.closed && await dispatchOne(db, userId, workerId, transmit(userId, entry.socket), new Date(), "auto")); }
  catch (error) { console.error("Falha ao enviar resposta automática; a fila tenta novamente enquanto a mensagem for recente.", error) }
  finally { entry.answering = false }
}

async function step(id: string) {
  const user = await db.collection<{ _id: string }>("users").findOne({ _id: id }, { projection: { _id: 1 } })
  if (!user) {
    const session = sessions.get(id)
    if (session) { sessions.delete(id); session.socket.end(new Error("user no longer exists")) }
    return
  }
  const now = new Date()
  const previous = await connections.findOneAndUpdate({ _id: id, $or: [{ workerId }, { leaseUntil: { $lte: now } }, { leaseUntil: { $exists: false } }] }, { $set: { workerId, heartbeat: now, leaseUntil: new Date(now.getTime() + 90000) } }, { returnDocument: "before" })
  if (!previous) {
    sessions.get(id)?.socket.end(new Error("worker lease lost"))
    sessions.delete(id)
    return
  }
  if (previous.workerId !== workerId) await jobs.updateMany({ userId: id, status: "sending" }, { $set: { status: "uncertain", reason: "Processo reiniciado durante envio; confira a conversa", updatedAt: now } })
  const current = (await connections.findOne({ _id: id, workerId }))!
  const active = sessions.get(current._id)
  if (!current.desired || !current.config.enabled || active?.command !== current.command) {
    if (active) {
      sessions.delete(current._id)
      if (!current.desired && active.command !== current.command) await active.socket.logout().catch(() => {})
      active.socket.end(new Error("connection stopped"))
    }
    if (!current.desired) {
      // Disconnect explicitly clears only this account's encrypted session.
      await db.collection("wa_auth").deleteMany({ userId: current._id })
      await connections.updateOne({ _id: current._id, workerId }, { $set: { state: "disconnected", qrEncrypted: null } })
      return
    }
    if (!current.config.enabled) return
  }
  const live = sessions.get(current._id)
  if (!live || (live.closed && Date.now() >= live.retryAt)) {
    if (live) { sessions.delete(current._id); live.socket.end(new Error("reconnecting")) }
    await connections.updateOne({ _id: current._id, workerId }, { $set: { state: "connecting" } })
    await connect(current)
  }
  if (Date.now() >= (birthdaysAt.get(id) ?? 0)) {
    birthdaysAt.set(id, Date.now() + 5 * 60_000)
    try { await generateBirthdays(db, current._id) }
    catch (error) { console.error("Falha ao preparar aniversários; confira a mídia e a configuração da conta.", error) }
  }
  const ready = sessions.get(current._id)
  if (ready && !ready.closed && Date.now() >= ready.readyAt) {
    await Promise.all(ready.inbound)
    await connections.updateOne({ _id: current._id, workerId, command: current.command, desired: true }, { $set: { state: "connected" } })
    try { await generateReminders(db, current._id) }
    catch (error) { console.error("Falha ao preparar mensagens da Agenda.", error) }
  }
  if (ready && !ready.closed) {
    await answer(current._id)
    await dispatchOne(db, current._id, workerId, transmit(current._id, ready.socket))
  }
}

/** Cada conta avança no próprio ritmo: um envio demorado não segura as outras. */
async function tick() {
  for await (const { _id } of connections.find({}, { projection: { _id: 1 } })) {
    if (steps.has(_id)) continue
    steps.set(_id, step(_id).catch(error => console.error("Falha ao processar uma conta; nova tentativa em 5 segundos.", error)).finally(() => steps.delete(_id)))
  }
}

process.on("SIGINT", () => { running = false })
process.on("SIGTERM", () => { running = false })
console.log(`Worker WhatsApp iniciado (PID ${process.pid}). Vincule a conta no CRM.`)
while (running) {
  try { await tick() } catch (error) { console.error("Worker indisponível temporariamente; nova tentativa em 5 segundos.", error) }
  if (running) await new Promise(resolve => setTimeout(resolve, 5000))
}
await Promise.all(steps.values())
for (const entry of sessions.values()) entry.socket.end(new Error("worker shutdown"))
await connections.updateMany({ workerId }, { $set: { leaseUntil: new Date(), state: "worker_offline", qrEncrypted: null } })
process.exit(0)
}
void main().catch(() => { console.error("Não foi possível iniciar o worker. Confira MongoDB e NEXTAUTH_SECRET em server/.env."); process.exitCode = 1 })
