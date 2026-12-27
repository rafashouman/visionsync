/**
 * Respostas automáticas: regras de decisão, sem banco e sem imports de servidor.
 * A tela usa as mesmas funções para simular a resposta antes de ligar.
 */
import { z } from "zod"
import { phoneVariants } from "@/lib/phone"
import { renderVariables, type VarContext } from "@/lib/quick-reply-vars"

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Informe horários no formato 00:00.")
const message = z.string().trim().max(2000, "A mensagem passou de 2000 caracteres.")

export const autoReplySchema = z.object({
  enabled: z.boolean(),
  /** "test": só os números de testPhones. "contacts": só quem já está em Contatos. "all": números novos entram em Contatos como lead. */
  audience: z.enum(["test", "contacts", "all"]),
  testPhones: z.array(z.string().regex(/^[1-9]\d{9,14}$/, "Informe os números de teste com DDD.")).max(5, "Use até 5 números de teste."),
  /** Silêncio depois que uma pessoa responde, para o robô não falar por cima. */
  humanPauseMinutes: z.number().int().min(5).max(1440),
  welcome: z.object({ enabled: z.boolean(), text: message }),
  away: z.object({ enabled: z.boolean(), text: message }),
  /** Índice 0 = domingo. Fim menor ou igual ao início atravessa a meia-noite. */
  days: z.array(z.object({ open: z.boolean(), start: time, end: time })).length(7),
  keywords: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9-]{1,40}$/),
    words: z.array(z.string().trim().min(1).max(60)).min(1, "Informe ao menos uma palavra para cada resposta.").max(10, "Use até 10 palavras por resposta."),
    text: message.min(1, "Escreva o texto de cada resposta por palavra-chave."),
  })).max(20, "Cadastre até 20 respostas por palavra-chave."),
  waiting: z.object({ enabled: z.boolean(), minutes: z.number().int().min(5).max(1440) }),
}).superRefine((config, ctx) => {
  if (config.enabled && config.audience === "test" && !config.testPhones.length) ctx.addIssue({ code: "custom", message: "Informe ao menos um número de teste.", path: ["testPhones"] })
  if (config.welcome.enabled && !config.welcome.text) ctx.addIssue({ code: "custom", message: "Escreva a mensagem de boas-vindas.", path: ["welcome", "text"] })
  if (config.away.enabled && !config.away.text) ctx.addIssue({ code: "custom", message: "Escreva a mensagem de fora do horário.", path: ["away", "text"] })
  if (new Set(config.keywords.map(rule => rule.id)).size !== config.keywords.length) ctx.addIssue({ code: "custom", message: "Há respostas por palavra-chave repetidas.", path: ["keywords"] })
})
export type AutoReplyConfig = z.infer<typeof autoReplySchema>
export type KeywordRule = AutoReplyConfig["keywords"][number]

const weekday = { open: true, start: "09:00", end: "18:00" }
const closed = { open: false, start: "09:00", end: "18:00" }
export const autoReplyDefaults: AutoReplyConfig = {
  enabled: false,
  audience: "test",
  testPhones: [],
  humanPauseMinutes: 60,
  welcome: { enabled: true, text: "{saudacao}, {primeiro_nome}! Recebemos sua mensagem e já vamos te atender. Enquanto isso, conta pra gente: como podemos ajudar?" },
  away: { enabled: true, text: "{saudacao}, {primeiro_nome}! Agora estamos fora do horário de atendimento. Sua mensagem ficou registrada e voltamos {volta}." },
  days: [closed, weekday, weekday, weekday, weekday, weekday, closed],
  keywords: [],
  waiting: { enabled: true, minutes: 30 },
}

/* ───────────── Horário de atendimento (Brasília) ───────────── */

const DAY = 1440
const toMinutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))

/** Minutos corridos no relógio de Brasília. Serve para comparar e somar, não é um instante UTC. */
function localMinutes(date: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date)
  const get = (type: string) => Number(parts.find(part => part.type === type)!.value)
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute")) / 60000
}

/** Períodos abertos em volta de agora, em minutos locais e em ordem. */
function openPeriods(days: AutoReplyConfig["days"], now: number) {
  const today = Math.floor(now / DAY) * DAY
  const periods: { start: number; end: number }[] = []
  for (let offset = -8; offset <= 8; offset++) {
    const base = today + offset * DAY
    const day = days[new Date(base * 60000).getUTCDay()]
    if (!day.open) continue
    const start = base + toMinutes(day.start)
    const end = base + toMinutes(day.end) + (toMinutes(day.end) <= toMinutes(day.start) ? DAY : 0)
    periods.push({ start, end })
  }
  return periods
}

export function businessHours(days: AutoReplyConfig["days"], at: Date) {
  const now = localMinutes(at)
  const periods = openPeriods(days, now)
  const open = periods.some(period => period.start <= now && now < period.end)
  if (open) return { open, closedMinutes: 0, reopens: "" }
  const lastEnd = Math.max(...periods.filter(period => period.end <= now).map(period => period.end))
  const next = periods.find(period => period.start > now)
  // Sem nenhum dia aberto: trata cada dia como um período fechado novo.
  const closedMinutes = Number.isFinite(lastEnd) ? now - lastEnd : now % DAY
  if (!next) return { open, closedMinutes, reopens: "" }
  const distance = Math.floor(next.start / DAY) - Math.floor(now / DAY)
  const clock = `${String(Math.floor((next.start % DAY) / 60)).padStart(2, "0")}:${String(next.start % 60).padStart(2, "0")}`
  const name = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"][new Date(next.start * 60000).getUTCDay()]
  return { open, closedMinutes, reopens: `${distance === 0 ? "hoje" : distance === 1 ? "amanhã" : name} às ${clock}` }
}

/* ───────────── Palavras-chave ───────────── */

const plain = (value: string) => ` ${value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `

/** Palavra ou frase inteira, sem diferenciar acentos e maiúsculas. Vale a primeira regra da lista. */
export function matchKeyword(rules: KeywordRule[], text: string): KeywordRule | null {
  const haystack = plain(text)
  if (!haystack.trim()) return null
  return rules.find(rule => rule.words.some(word => plain(word).trim() && haystack.includes(plain(word)))) ?? null
}

/* ───────────── Decisão ───────────── */

/** O número está dentro do alcance escolhido? Em "contacts" depende de já ter cadastro. */
export function reaches(config: AutoReplyConfig, phone: string, isContact: boolean) {
  if (!config.enabled) return false
  if (config.audience === "test") return phoneVariants(phone).some(item => config.testPhones.includes(item))
  return config.audience === "all" || isContact
}

export type ReplyPlan = { welcome: boolean; away: boolean; rule: KeywordRule | null; closedMinutes: number; reopens: string }

/** O que se aplica a esta mensagem. Quem chama ainda confere repetição e pausa por atendimento humano. */
export function planReply(config: AutoReplyConfig, input: { text: string; at: Date; isNew: boolean }): ReplyPlan {
  const hours = businessHours(config.days, input.at)
  const away = config.away.enabled && !hours.open
  return {
    away,
    // Fora do horário, o aviso já recebe o cliente novo: duas saudações seguidas cansam.
    welcome: config.welcome.enabled && input.isNew && !away,
    rule: matchKeyword(config.keywords, input.text),
    closedMinutes: hours.closedMinutes,
    reopens: hours.reopens,
  }
}

/** Uma mensagem só: saudação ou aviso primeiro, depois a resposta da palavra-chave. */
export function composeReply(config: AutoReplyConfig, plan: ReplyPlan, context: VarContext) {
  const parts = [plan.away ? config.away.text : plan.welcome ? config.welcome.text : "", plan.rule?.text ?? ""].filter(Boolean)
  return renderVariables(parts.join("\n\n"), { ...context, reopens: plan.reopens }).trim()
}
