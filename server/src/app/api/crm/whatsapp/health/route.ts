import { NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import { autoReplyDefaults } from "@/lib/whatsapp/auto-reply"
import { countWaiting, whatsappConnectionHealth, whatsappQueueHealth } from "@/lib/whatsapp/history"
import { connectorReady, getConnection, whatsappDb } from "@/lib/whatsapp/store"

export const runtime = "nodejs"

export async function GET() {
  const headers = { "Cache-Control": "private, no-store" }
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: "Não autorizado" }, { status: 401, headers })
  try {
    const db = await whatsappDb()
    const connection = await getConnection(db, session.user.id)
    const queue = await whatsappQueueHealth(db, session.user.id)
    const { connectionProblem, workerOnline } = whatsappConnectionHealth(connection)
    const waitingRule = connection?.autoReply.waiting ?? autoReplyDefaults.waiting
    // Sem conexão ao vivo o estado das conversas é só o da última importação: não vira alerta.
    const waiting = workerOnline && connection?.state === "connected" ? await countWaiting(db, session.user.id, waitingRule) : 0
    return NextResponse.json({ connectionProblem, review: queue.review, unreviewed: queue.unreviewed, ready: connectorReady(connection), waiting, waitingMinutes: waitingRule.minutes }, { headers })
  } catch (error) {
    console.error("[whatsapp health]", error)
    return NextResponse.json({ error: "Não foi possível consultar os envios." }, { status: 503, headers })
  }
}
