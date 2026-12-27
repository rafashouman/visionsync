import { MongoClient, type Db } from "mongodb"
import { randomUUID } from "node:crypto"
import { autoReplyDefaults, type AutoReplyConfig } from "./auto-reply"
import { defaults, LEGACY_BIRTHDAY_TEXT, type PilotConfig, type MessageKind } from "./policy"
import type { Attachment } from "./media"
import { phoneVariants } from "../phone"

export type Connection = {
  _id: string; config: PilotConfig; autoReply?: AutoReplyConfig; desired: boolean; command: string;
  state?: string; phone?: string; qrEncrypted?: string | null; qrUntil?: Date;
  heartbeat?: Date; leaseUntil?: Date; workerId?: string; updatedAt: Date;
}
export type Job = {
  _id: string; userId: string; contactId: string; phone: string; name: string;
  kind: MessageKind; text: string; dueAt: Date; expiresAt: Date;
  status: "review" | "queued" | "sending" | "submitted" | "delivered" | "read" | "uncertain" | "canceled" | "expired";
  key: string; createdAt: Date; updatedAt: Date; attemptedAt?: Date; messageId?: string; reason?: string;
  checkedAt?: Date;
  eventAt: Date; approved?: boolean;
  attachment?: Attachment;
  to?: string; // número usado pelo WhatsApp, quando difere do cadastro
  reminderId?: string; chargeId?: string;
}
/** Estado mínimo da conversa para as respostas automáticas. Não guarda conteúdo. */
export type Chat = {
  _id: string; userId: string; phone: string; updatedAt: Date;
  lastInboundAt?: Date; lastHumanAt?: Date; lastAwayAt?: Date; ruleAt?: Record<string, Date>;
}
export type PilotContact = { _id: string; userId: string; name: string; phone: string; birthDate?: Date; waLastAt?: Date | null; waLastFromMe?: boolean; dealStage?: string; leadStatus?: string }
const cache = globalThis as unknown as { waMongo?: Promise<MongoClient> }
export async function whatsappDb(): Promise<Db> {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL não configurada")
  cache.waMongo ??= new MongoClient(process.env.DATABASE_URL, { maxPoolSize: 4, serverSelectionTimeoutMS: 5000 }).connect().catch(error => { cache.waMongo = undefined; throw error })
  return (await cache.waMongo).db()
}
export async function ensureWhatsappIndexes(db: Db) {
  await db.collection<Job>("wa_jobs").createIndex({ userId: 1, key: 1 }, { unique: true })
  await db.collection<Job>("wa_jobs").createIndex({ userId: 1, status: 1, dueAt: 1 })
  await db.collection<Job>("wa_jobs").createIndex({ userId: 1, messageId: 1 })
  await db.collection("wa_auth").createIndex({ userId: 1, key: 1 }, { unique: true })
  await db.collection("wa_exclusions").createIndex({ userId: 1, phone: 1 }, { unique: true })
  await db.collection<Chat>("wa_chats").createIndex({ updatedAt: 1 }, { expireAfterSeconds: 180 * 86400 })
}
export async function getConnection(db: Db, userId: string) {
  // Contas antigas não têm autoReply nem os campos mais novos: completa na leitura, sem reescrever o banco.
  const row = await db.collection<Connection>("wa_connections").findOne({ _id: userId })
  if (!row) return null
  const config = { ...defaults, ...row.config }
  if (config.birthdayText === LEGACY_BIRTHDAY_TEXT) config.birthdayText = defaults.birthdayText
  return { ...row, config, autoReply: { ...autoReplyDefaults, ...row.autoReply } }
}
export async function saveAutoReply(db: Db, userId: string, autoReply: AutoReplyConfig) {
  await db.collection<Connection>("wa_connections").updateOne({ _id: userId }, {
    $set: { autoReply, updatedAt: new Date() },
    $setOnInsert: { config: defaults, desired: false, command: randomUUID(), state: "disconnected" },
  }, { upsert: true })
  // Salvar recomeça o teste: os números de teste voltam a ser "primeiro contato".
  if (autoReply.audience === "test") await db.collection<Chat>("wa_chats").deleteMany({ _id: { $in: autoReply.testPhones.flatMap(phoneVariants).map(phone => `${userId}:${phone}`) } })
}
/** Pronto para transmitir agora: vinculado, com sinal recente e fila liberada. */
export function connectorReady(connection: Connection | null, now = new Date()) {
  return Boolean(connection?.config.enabled && !connection.config.paused && connection.desired && connection.state === "connected" && connection.heartbeat && now.getTime() - connection.heartbeat.getTime() <= 45000)
}
export async function putJob(db: Db, job: Omit<Job, "_id" | "createdAt" | "updatedAt">) {
  const now = new Date()
  try {
    await db.collection<Job>("wa_jobs").updateOne({ userId: job.userId, key: job.key }, { $setOnInsert: { ...job, _id: randomUUID(), createdAt: now, updatedAt: now } }, { upsert: true })
  } catch (error) { if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error }
}
export async function saveConfig(db: Db, userId: string, config: PilotConfig) {
  await db.collection<Connection>("wa_connections").updateOne({ _id: userId }, {
    $set: { config, updatedAt: new Date() },
    $setOnInsert: { desired: false, command: randomUUID(), state: "disconnected" },
  }, { upsert: true })
}
export { defaults }
