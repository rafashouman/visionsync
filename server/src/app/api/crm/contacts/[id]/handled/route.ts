import { NextRequest, NextResponse } from "next/server"
import { prisma } from "@/lib/prisma"
import { getAuthUser } from "@/lib/crm-auth"

// POST /api/crm/contacts/[id]/handled -> tira de "esperam sua resposta" até a pessoa escrever de novo.
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const user = await getAuthUser(req)
  if (!user) return NextResponse.json({ error: "Não autorizado" }, { status: 401 })
  const { id } = await ctx.params
  const result = await prisma.contact.updateMany({ where: { id, userId: user.id }, data: { waHandledAt: new Date() } })
  if (!result.count) return NextResponse.json({ error: "Contato não encontrado" }, { status: 404 })
  return NextResponse.json({ ok: true })
}
