import { NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import { limitedBody } from "@/lib/local-storage"
import { hasTrustedOrigin } from "@/lib/request-origin"
import { autoReplyDefaults, autoReplySchema } from "@/lib/whatsapp/auto-reply"
import { whatsappConnectionHealth } from "@/lib/whatsapp/history"
import { connectorReady, ensureWhatsappIndexes, getConnection, saveAutoReply, whatsappDb, type Job } from "@/lib/whatsapp/store"

export const runtime = "nodejs"
const headers = { "Cache-Control": "private, no-store" }

// GET /api/crm/whatsapp/auto-reply -> configuração e situação das respostas automáticas.
export async function GET() {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: "Não autorizado" }, { status: 401, headers })
  try {
    const db = await whatsappDb()
    const userId = session.user.id
    const jobs = db.collection<Job>("wa_jobs")
    const [connection, sentWeek, queued] = await Promise.all([
      getConnection(db, userId),
      jobs.countDocuments({ userId, kind: "auto", status: { $in: ["submitted", "delivered", "read"] }, createdAt: { $gte: new Date(Date.now() - 7 * 86400000) } }),
      jobs.countDocuments({ userId, status: "queued", expiresAt: { $gt: new Date() } }),
    ])
    return NextResponse.json({
      config: connection?.autoReply ?? autoReplyDefaults,
      ownerName: session.user.name ?? "",
      connected: whatsappConnectionHealth(connection).workerOnline && !!connection?.desired && connection.config.enabled && connection.state === "connected",
      ready: connectorReady(connection),
      paused: connection?.config.paused ?? true,
      queued, sentWeek,
    }, { headers })
  } catch (error) { console.error("[auto-reply GET]", error); return NextResponse.json({ error: "Não foi possível consultar as respostas automáticas." }, { status: 503, headers }) }
}

// PUT /api/crm/whatsapp/auto-reply -> salva tudo de uma vez. Só pelo painel: a extensão não administra envios.
export async function PUT(req: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: "Não autorizado" }, { status: 401 })
  if (!hasTrustedOrigin(req)) return NextResponse.json({ error: "Origem inválida" }, { status: 403 })
  let body: unknown
  try { body = JSON.parse(Buffer.from(await limitedBody(req, 200_000)).toString("utf8")) }
  catch { return NextResponse.json({ error: "Solicitação muito grande ou inválida" }, { status: 400 }) }
  const parsed = autoReplySchema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dados inválidos" }, { status: 400 })
  try {
    const db = await whatsappDb()
    await ensureWhatsappIndexes(db)
    await saveAutoReply(db, session.user.id, parsed.data)
    return NextResponse.json({ ok: true })
  } catch (error) { console.error("[auto-reply PUT]", error); return NextResponse.json({ error: "Não foi possível salvar as respostas automáticas." }, { status: 503 }) }
}
