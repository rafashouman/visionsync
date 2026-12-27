import { test } from "node:test"
import assert from "node:assert/strict"
import { MongoMemoryServer } from "mongodb-memory-server"
import { MongoClient } from "mongodb"
import { autoReplyDefaults, autoReplySchema, businessHours, composeReply, matchKeyword, planReply, type AutoReplyConfig } from "../src/lib/whatsapp/auto-reply"
import { dispatchOne, generateBirthdays, generateReminders } from "../src/lib/whatsapp/engine"
import { countWaiting } from "../src/lib/whatsapp/history"
import { deliveryPhone, handleIncoming, readContent, recordOutgoing, resolvePhone, takeOverReminder, type Incoming } from "../src/lib/whatsapp/inbox"
import { defaults, LEGACY_BIRTHDAY_TEXT, renderMessage } from "../src/lib/whatsapp/policy"
import { ensureWhatsappIndexes, getConnection, putJob, saveAutoReply, saveConfig, type Chat, type Connection, type Job, type PilotContact } from "../src/lib/whatsapp/store"
import { phoneVariants } from "../src/lib/phone"

/** Terça-feira, 10/11/2026. Brasília = UTC-3. */
const at = (clock: string, day = "2026-11-10") => new Date(`${day}T${clock}:00-03:00`)
const price = { id: "price", words: ["preço", "quanto custa"], text: "A partir de R$ 100." }
const pix = { id: "pix", words: ["pix"], text: "Chave: loja@exemplo.test" }

test("business hours: open, closed, reopening text, past midnight, 24 hours and never open", () => {
  const { days } = autoReplyDefaults
  assert.equal(businessHours(days, at("09:00")).open, true)
  assert.equal(businessHours(days, at("17:59")).open, true)
  assert.deepEqual(businessHours(days, at("18:00")), { open: false, closedMinutes: 0, reopens: "amanhã às 09:00" })
  assert.deepEqual(businessHours(days, at("08:30")), { open: false, closedMinutes: 870, reopens: "hoje às 09:00" })
  // Sexta à noite: o próximo dia aberto é segunda.
  assert.equal(businessHours(days, at("20:00", "2026-11-13")).reopens, "segunda às 09:00")
  const night = days.map(() => ({ open: true, start: "18:00", end: "02:00" }))
  assert.equal(businessHours(night, at("01:00")).open, true)
  assert.equal(businessHours(night, at("02:00")).open, false)
  const always = days.map(() => ({ open: true, start: "00:00", end: "00:00" }))
  for (const clock of ["00:00", "12:00", "23:59"]) assert.equal(businessHours(always, at(clock)).open, true)
  const never = days.map(day => ({ ...day, open: false }))
  assert.deepEqual(businessHours(never, at("10:00")), { open: false, closedMinutes: 600, reopens: "" })
})

test("keywords match whole words without accents or case, first rule wins", () => {
  assert.equal(matchKeyword([price, pix], "Qual o PRECO?")?.id, "price")
  assert.equal(matchKeyword([price, pix], "quanto   custa, moça")?.id, "price")
  assert.equal(matchKeyword([price, pix], "aceita pix? qual o preço?")?.id, "price")
  assert.equal(matchKeyword([price, pix], "meu celular é um pixel"), null)
  assert.equal(matchKeyword([price, pix], "🙂"), null)
  assert.equal(matchKeyword([{ ...price, words: ["?!"] }], "oi ?!"), null)
})

test("replies combine greeting and keyword, and read well without a name", () => {
  const config: AutoReplyConfig = { ...autoReplyDefaults, keywords: [price] }
  const open = planReply(config, { text: "qual o preço?", at: at("10:00"), isNew: true })
  assert.deepEqual([open.welcome, open.away, open.rule?.id], [true, false, "price"])
  const text = composeReply(config, open, { contactName: "Mariana Souza", now: at("10:00") })
  assert.match(text, /^Bom dia, Mariana! /)
  assert.match(text, /\n\nA partir de R\$ 100\.$/)
  assert.match(composeReply(config, open, { contactName: "5511999990000", now: at("10:00") }), /^Bom dia! Recebemos/)
  const closed = planReply(config, { text: "oi", at: at("20:00"), isNew: true })
  assert.deepEqual([closed.welcome, closed.away], [false, true])
  assert.match(composeReply(config, closed, { contactName: "Mariana", now: at("20:00") }), /voltamos amanhã às 09:00\.$/)
  const known = planReply(config, { text: "oi", at: at("10:00"), isNew: false })
  assert.equal(composeReply(config, known, {}), "")
  assert.equal(renderMessage("Oi, {primeiro_nome}! Tudo bem?", "5511999990000"), "Oi! Tudo bem?")
})

test("configuration refuses empty enabled messages, invalid hours and rules without words", () => {
  assert.equal(autoReplySchema.safeParse(autoReplyDefaults).success, true)
  assert.equal(autoReplySchema.safeParse({ ...autoReplyDefaults, welcome: { enabled: true, text: " " } }).success, false)
  assert.equal(autoReplySchema.safeParse({ ...autoReplyDefaults, welcome: { enabled: false, text: "" } }).success, true)
  assert.equal(autoReplySchema.safeParse({ ...autoReplyDefaults, days: autoReplyDefaults.days.map(day => ({ ...day, start: "25:00" })) }).success, false)
  assert.equal(autoReplySchema.safeParse({ ...autoReplyDefaults, keywords: [{ ...price, words: [] }] }).success, false)
  assert.equal(autoReplySchema.safeParse({ ...autoReplyDefaults, keywords: [{ ...price, id: "$where.x" }] }).success, false)
})

test("message content and phone are read from every envelope without taking the owner's own number", async () => {
  assert.deepEqual(readContent({ conversation: "oi" }), { type: "message", text: "oi" })
  assert.deepEqual(readContent({ messageContextInfo: {}, extendedTextMessage: { text: "oi" } }), { type: "message", text: "oi" })
  assert.deepEqual(readContent({ imageMessage: { caption: "foto" } }), { type: "message", text: "foto" })
  assert.deepEqual(readContent({ audioMessage: {} }), { type: "message", text: "" })
  assert.equal(readContent({ reactionMessage: { text: "👍" } }).type, "reaction")
  assert.equal(readContent({ protocolMessage: {} }).type, "system")
  assert.equal(readContent(undefined).type, "empty")
  const none = async () => null
  const own = "5511900000000"
  assert.equal(await resolvePhone({ remoteJid: "5511999999999@s.whatsapp.net" }, own, none), "5511999999999")
  assert.equal(await resolvePhone({ remoteJid: "123@lid", remoteJidAlt: "5511999999999@s.whatsapp.net" }, own, none), "5511999999999")
  assert.equal(await resolvePhone({ remoteJid: "123@lid", remoteJidAlt: `${own}@s.whatsapp.net` }, own, async () => "5511999999999:0@s.whatsapp.net"), "5511999999999")
  assert.equal(await resolvePhone({ remoteJid: "123@lid", remoteJidAlt: `${own}@s.whatsapp.net` }, own, none), "")
  for (const jid of ["123-456@g.us", "status@broadcast", "1@newsletter", `${own}@s.whatsapp.net`]) assert.equal(await resolvePhone({ remoteJid: jid, remoteJidAlt: "5511999999999@s.whatsapp.net" }, own, none), "", jid)
  assert.deepEqual(phoneVariants("5511999999999"), ["5511999999999", "551199999999"])
  assert.deepEqual(phoneVariants("551199999999"), ["551199999999", "5511999999999"])
  // Telefone fixo e números de outros países não têm nono dígito.
  assert.deepEqual(phoneVariants("551133334444"), ["551133334444"])
  assert.deepEqual(phoneVariants("14155552671"), ["14155552671"])
})

test("automatic replies, reminders and waiting customers with a fake transport", async t => {
  const mongo = await MongoMemoryServer.create()
  const client = await new MongoClient(mongo.getUri()).connect()
  const db = client.db("auto_reply_test")
  const userId = "agency", workerId = "worker-a", phone = "5511999999999", stranger = "5521988887777"
  const now = at("10:00")
  const sent: { phone: string; text: string }[] = []
  const send = async (to: string, text: string, _id: string, job: Job) => { sent.push({ phone: job.to ?? to, text }) }
  const jobs = db.collection<Job>("wa_jobs"), contacts = db.collection<PilotContact>("contacts"), chats = db.collection<Chat>("wa_chats")
  const reminders = db.collection<{ _id: string; userId: string; contactId: string; dueAt: Date; autoSend?: boolean; doneAt?: Date | null; scheduledMessage?: string }>("reminders")
  const charges = db.collection<{ _id: string; userId: string; status: string }>("charges")
  let sequence = 0
  const incoming = (extra: Partial<Incoming> = {}): Incoming => ({ id: `msg-${++sequence}`, phone, at: now, text: "oi", type: "message", optOut: false, ...extra })
  const dispatch = (when = now) => dispatchOne(db, userId, workerId, send, when)
  /** Zera tudo e liga as respostas automáticas. */
  async function seed(auto: Partial<AutoReplyConfig> = {}, config = {}) {
    for (const collection of [jobs, contacts, chats, reminders, charges, db.collection("wa_exclusions")]) await collection.deleteMany({})
    await db.collection<Connection>("wa_connections").replaceOne({ _id: userId }, {
      config: { ...defaults, enabled: true, paused: false, ...config }, autoReply: { ...autoReplyDefaults, audience: "all", enabled: true, ...auto },
      desired: true, command: "start", state: "connected", workerId, leaseUntil: new Date("2030-01-01"), updatedAt: now,
    }, { upsert: true })
    await contacts.insertOne({ _id: "contact-a", userId, phone, name: "Ana Silva" })
    sent.length = 0
  }
  try {
    await ensureWhatsappIndexes(db)
    await db.collection("contacts").createIndex({ userId: 1, phone: 1 }, { unique: true })

    await t.test("a new number becomes a lead and is welcomed once, even without individual approval", async () => {
      await seed()
      assert.equal(await handleIncoming(db, userId, incoming({ phone: stranger, pushName: "Bruna Lima" }), now), true)
      const lead = await contacts.findOne({ userId, phone: stranger })
      assert.equal(lead?.name, "Bruna Lima"); assert.equal(lead?.leadStatus, "novo"); assert.equal(lead?.waLastFromMe, false)
      assert.equal(await dispatch(), true)
      assert.match(sent[0].text, /^Bom dia, Bruna! Recebemos/)
      assert.equal(sent[0].phone, stranger)
      assert.equal(await handleIncoming(db, userId, incoming({ phone: stranger, text: "tudo bem?" }), now), false)
    })
    await t.test("simultaneous first messages create one lead and one welcome", async () => {
      await seed()
      await Promise.all(Array.from({ length: 6 }, () => handleIncoming(db, userId, incoming({ phone: stranger }), now)))
      assert.equal(await contacts.countDocuments({ userId, phone: stranger }), 1)
      assert.equal(await jobs.countDocuments({ kind: "auto" }), 1)
    })
    await t.test("the same message delivered twice is answered once", async () => {
      await seed({ keywords: [price] })
      const message = incoming({ text: "preço" })
      await handleIncoming(db, userId, message, now); await handleIncoming(db, userId, message, now)
      assert.equal(await jobs.countDocuments({ kind: "auto" }), 1)
    })
    await t.test("switched off: unknown numbers are ignored and nothing is stored about them", async () => {
      await seed({ enabled: false })
      assert.equal(await handleIncoming(db, userId, incoming({ phone: stranger }), now), false)
      await recordOutgoing(db, userId, stranger, now)
      assert.equal(await contacts.countDocuments({ phone: stranger }), 0)
      assert.equal(await chats.countDocuments({ phone: stranger }), 0)
      await handleIncoming(db, userId, incoming(), now)
      assert.equal((await contacts.findOne({ _id: "contact-a" }))?.waLastFromMe, false)
      assert.equal(await jobs.countDocuments(), 0)
    })
    await t.test("audience limited to contacts never answers or registers strangers", async () => {
      await seed({ audience: "contacts", keywords: [price] })
      assert.equal(await handleIncoming(db, userId, incoming({ phone: stranger, text: "preço" }), now), false)
      assert.equal(await contacts.countDocuments({ phone: stranger }), 0)
      assert.equal(await handleIncoming(db, userId, incoming({ text: "preço" }), now), true)
    })
    await t.test("test mode answers only the listed numbers, and saving restarts the test", async () => {
      const config: AutoReplyConfig = { ...autoReplyDefaults, enabled: true, audience: "test", testPhones: [phone], keywords: [price] }
      await seed(config)
      assert.equal(await handleIncoming(db, userId, incoming({ phone: stranger, text: "preço" }), now), false)
      assert.equal(await contacts.countDocuments({ phone: stranger }), 0)
      // Já está em Contatos e o WhatsApp o identifica sem o nono dígito: ainda assim recebe as boas-vindas.
      const short = "551199999999"
      assert.equal(await handleIncoming(db, userId, incoming({ phone: short }), now), true)
      assert.equal(await handleIncoming(db, userId, incoming({ phone: short }), now), false)
      await saveAutoReply(db, userId, config)
      assert.equal(await handleIncoming(db, userId, incoming({ phone: short }), now), true)
      assert.equal(autoReplySchema.safeParse({ ...config, testPhones: [] }).success, false)
    })
    await t.test("the out-of-hours notice goes once per closed period", async () => {
      await seed()
      const night = at("20:00"), later = at("23:00"), nextNight = at("20:00", "2026-11-11")
      const results = await Promise.all([1, 2, 3].map(() => handleIncoming(db, userId, incoming({ at: night }), night)))
      assert.equal(results.filter(Boolean).length, 1)
      assert.equal(await handleIncoming(db, userId, incoming({ at: later }), later), false)
      assert.equal(await handleIncoming(db, userId, incoming({ at: nextNight }), nextNight), true)
    })
    await t.test("keyword answers respect the 6-hour repeat limit, which also ends loops between robots", async () => {
      await seed({ keywords: [price, pix] })
      assert.equal(await handleIncoming(db, userId, incoming({ text: "preço?" }), now), true)
      assert.equal(await handleIncoming(db, userId, incoming({ text: "preço?" }), now), false)
      assert.equal(await handleIncoming(db, userId, incoming({ text: "tem pix?" }), now), true)
      const afternoon = at("16:30")
      assert.equal(await handleIncoming(db, userId, incoming({ text: "preço?", at: afternoon }), afternoon), true)
    })
    await t.test("silence while a person is answering, and again after the pause ends", async () => {
      await seed({ keywords: [price], humanPauseMinutes: 60 })
      await recordOutgoing(db, userId, phone, at("09:30"))
      assert.equal(await handleIncoming(db, userId, incoming({ text: "preço" }), now), false)
      assert.equal(await handleIncoming(db, userId, incoming({ text: "preço", at: at("10:31") }), at("10:31")), true)
    })
    await t.test("a person who answers first cancels the queued reply and stops the waiting state", async () => {
      await seed({ keywords: [price] })
      await handleIncoming(db, userId, incoming({ text: "preço" }), now)
      await recordOutgoing(db, userId, phone, at("10:01"))
      assert.equal((await jobs.findOne({ kind: "auto" }))?.status, "canceled")
      const contact = await contacts.findOne({ _id: "contact-a" })
      assert.equal(contact?.waLastFromMe, true)
      await dispatch(at("10:02")); assert.equal(sent.length, 0)
    })
    await t.test("an automatic reply does not count as service: the customer keeps waiting", async () => {
      await seed({ keywords: [price] })
      await handleIncoming(db, userId, incoming({ text: "preço" }), now)
      await dispatch(); assert.equal(sent.length, 1)
      const rule = { enabled: true, minutes: 30 }
      assert.equal(await countWaiting(db, userId, rule, at("10:29")), 0)
      assert.equal(await countWaiting(db, userId, rule, at("10:31")), 1)
      assert.equal(await countWaiting(db, userId, { ...rule, enabled: false }, at("10:31")), 0)
      assert.equal(await countWaiting(db, userId, rule, at("10:31", "2026-11-14")), 0)
      await contacts.updateOne({ _id: "contact-a" }, { $set: { waHandledAt: at("10:32") } as object })
      assert.equal(await countWaiting(db, userId, rule, at("10:40")), 0)
      await handleIncoming(db, userId, incoming({ at: at("10:45") }), at("10:45"))
      assert.equal(await countWaiting(db, userId, rule, at("11:20")), 1)
      await recordOutgoing(db, userId, phone, at("11:21"))
      assert.equal(await countWaiting(db, userId, rule, at("12:00")), 0)
    })
    await t.test("blocked contacts, opt-out, reactions, old messages and pause send nothing", async () => {
      await seed({ keywords: [price] })
      assert.equal(await handleIncoming(db, userId, incoming({ type: "reaction", text: "preço" }), now), false)
      assert.equal((await contacts.findOne({ _id: "contact-a" }))?.waLastAt, undefined)
      assert.equal(await handleIncoming(db, userId, incoming({ text: "preço" }), at("10:11")), false)
      assert.equal(await handleIncoming(db, userId, incoming({ phone: stranger, text: "parar", optOut: true }), now), false)
      assert.equal(await contacts.countDocuments({ phone: stranger }), 0)
      await handleIncoming(db, userId, incoming({ text: "parar", optOut: true }), now)
      assert.equal(await handleIncoming(db, userId, incoming({ text: "preço" }), now), false)
      await seed({ keywords: [price] }, { paused: true })
      await handleIncoming(db, userId, incoming({ text: "preço" }), now)
      assert.equal(await dispatch(), false); assert.equal(sent.length, 0)
      await db.collection<Connection>("wa_connections").updateOne({ _id: userId }, { $set: { "config.paused": false } })
      // Resposta atrasada demais expira em vez de sair fora de contexto.
      await dispatch(at("10:20")); assert.equal(sent.length, 0)
      assert.equal((await jobs.findOne({ kind: "auto" }))?.status, "expired")
    })
    await t.test("turning the feature off cancels replies still in the queue", async () => {
      await seed({ keywords: [price] })
      await handleIncoming(db, userId, incoming({ text: "preço" }), now)
      await saveAutoReply(db, userId, { ...autoReplyDefaults, enabled: false })
      await dispatch(); assert.equal(sent.length, 0)
      assert.equal((await jobs.findOne({ kind: "auto" }))?.status, "canceled")
    })
    await t.test("a contact saved with the ninth digit is recognized and answered at the WhatsApp number", async () => {
      await seed({ keywords: [price] })
      const short = "551199999999"
      assert.equal(await handleIncoming(db, userId, incoming({ phone: short, text: "preço" }), now), true)
      assert.equal(await contacts.countDocuments({ userId }), 1)
      await dispatch(); assert.equal(sent[0].phone, short)
      assert.equal(await deliveryPhone(db, userId, phone), short)
      assert.equal(await deliveryPhone(db, userId, stranger), stranger)
    })
    await t.test("saving the other settings never erases automatic replies", async () => {
      await seed({ keywords: [pix] })
      await saveConfig(db, userId, { ...defaults, birthday: true })
      const connection = await getConnection(db, userId)
      assert.equal(connection?.autoReply.enabled, true); assert.equal(connection?.autoReply.keywords.length, 1)
    })
    await t.test("birthday messages wait for 9 am and no longer carry another company's signature", async () => {
      await seed({}, { birthday: true, automatic: true, birthdayText: LEGACY_BIRTHDAY_TEXT })
      await contacts.updateOne({ _id: "contact-a" }, { $set: { birthDate: new Date("1990-11-10T15:00:00Z") } })
      await generateBirthdays(db, userId, at("00:05"))
      const job = await jobs.findOne({ kind: "birthday" })
      assert.equal(job?.dueAt.toISOString(), at("09:00").toISOString())
      assert.doesNotMatch(job!.text, /NexuSync/)
      await dispatch(at("08:59")); assert.equal(sent.length, 0)
      await dispatch(at("09:00")); assert.equal(sent.length, 1)
    })
    const remind = (extra: object = {}) => reminders.insertOne({ _id: "rem-1", userId, contactId: "contact-a", dueAt: now, autoSend: true, doneAt: null, scheduledMessage: "{saudacao}, {primeiro_nome}!", ...extra })
    await t.test("automatic reminders are sent once on time and then marked as done", async () => {
      await seed(); await remind()
      await generateReminders(db, userId, at("09:59")); assert.equal(await jobs.countDocuments(), 0)
      await Promise.all([1, 2, 3].map(() => generateReminders(db, userId, now)))
      assert.equal(await jobs.countDocuments(), 1)
      await dispatch(); await dispatch()
      assert.deepEqual(sent.map(item => item.text), ["Bom dia, Ana!"])
      assert.ok((await reminders.findOne({ _id: "rem-1" }))?.doneAt)
      assert.equal(await takeOverReminder(db, userId, "rem-1", now), false)
    })
    await t.test("manual, late or paused reminders are not sent by the server", async () => {
      await seed(); await remind({ autoSend: false }); await generateReminders(db, userId, now)
      await seed(); await remind({ dueAt: at("07:00") }); await generateReminders(db, userId, now)
      assert.equal(await jobs.countDocuments(), 0)
      await seed({}, { paused: true }); await remind(); await generateReminders(db, userId, now)
      assert.equal(await jobs.countDocuments(), 0)
    })
    await t.test("done, postponed or taken-over reminders cancel what was already queued", async () => {
      for (const change of [{ doneAt: now }, { dueAt: at("15:00") }, { autoSend: false }]) {
        await seed(); await remind(); await generateReminders(db, userId, now)
        await reminders.updateOne({ _id: "rem-1" }, { $set: change })
        await dispatch(); assert.equal(sent.length, 0, JSON.stringify(change))
        assert.equal((await jobs.findOne({}))?.status, "canceled")
      }
      await seed(); await remind(); await generateReminders(db, userId, now)
      assert.equal(await takeOverReminder(db, userId, "rem-1", now), true)
      await dispatch(); assert.equal(sent.length, 0)
    })
    await t.test("a charge paid before leaving the queue is not collected", async () => {
      for (const [status, expected] of [["PENDING", 1], ["PAID", 0]] as const) {
        await seed(); await charges.insertOne({ _id: "charge-1", userId, status })
        await putJob(db, { userId, contactId: "contact-a", phone, name: "Ana", kind: "charge", chargeId: "charge-1", text: "Pix", dueAt: now, expiresAt: at("10:10"), eventAt: now, status: "queued", approved: true, key: `charge:${status}` })
        await dispatch(); assert.equal(sent.length, expected, status)
      }
    })
  } finally { await client.close(); await mongo.stop() }
})
