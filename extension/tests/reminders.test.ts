import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { randomUUID } from "node:crypto"
const source = readFileSync(new URL("../content.js", import.meta.url), "utf8")

type Reminder = { id: string; contactPhone: string; scheduledMessage?: string; autoSend?: boolean; dueAt: string }
function fixture(takeover: { ok: boolean; status: number; data?: unknown }) {
  const notices: string[] = [], requests: { method?: string; path?: string; body?: unknown }[] = [], sent: string[] = []
  const adapter = runInNewContext(`${source}
    toast = message => notices.push(message);
    resolveChat = async () => ({ phone: "5511999999999" }); sendState = () => {};
    api = async (method, path, body) => { requests.push({ method, path, body }); return takeover };
    useReply = async reply => { sent.push(reply.text); return true };
    ({ sendScheduledReminder, reminderAlertAt })`, {
    document: { addEventListener() {}, createElement() { return { setAttribute() {} } }, body: { appendChild() {} } },
    chrome: { runtime: { id: "test-extension", sendMessage() {} } },
    setInterval() { return 42 }, clearInterval() {}, setTimeout, clearTimeout, btoa, crypto: { randomUUID },
    notices, requests, sent, takeover,
  }) as { sendScheduledReminder: (reminder: Reminder) => Promise<boolean>; reminderAlertAt: (reminder: Reminder) => number }
  return { ...adapter, notices, requests, sent }
}
const base = { id: "r1", contactPhone: "5511999999999", scheduledMessage: "Oi", dueAt: "2026-12-27T12:00:00.000Z" }

test("manual reminders alert on time; automatic ones only after the server had its chance", () => {
  const f = fixture({ ok: true, status: 200 })
  const due = Date.parse(base.dueAt)
  assert.equal(f.reminderAlertAt(base), due)
  assert.equal(f.reminderAlertAt({ ...base, autoSend: true }), due + 120000)
})
test("sending an automatic reminder by hand first takes it out of the server queue", async () => {
  const f = fixture({ ok: true, status: 200 })
  assert.equal(await f.sendScheduledReminder({ ...base, autoSend: true }), true)
  assert.equal(f.requests[0].method, "PATCH")
  assert.equal(f.requests[0].path, "/api/crm/reminders/r1")
  assert.deepEqual({ ...(f.requests[0].body as object) }, { action: "takeover" })
  assert.deepEqual([...f.sent], ["Oi"])
})
test("when the server already sent the message, the plugin does not send it again", async () => {
  const f = fixture({ ok: false, status: 409, data: { error: "Já saiu" } })
  assert.equal(await f.sendScheduledReminder({ ...base, autoSend: true }), false)
  assert.equal(f.sent.length, 0)
  assert.deepEqual([...f.notices], ["Já saiu"])
})
test("manual reminders keep sending without asking the server", async () => {
  const f = fixture({ ok: false, status: 500 })
  assert.equal(await f.sendScheduledReminder(base), true)
  assert.equal(f.requests.length, 0)
})
