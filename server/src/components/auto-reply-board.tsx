"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { Plus, Trash2 } from "lucide-react"
import { PageHeader } from "@/components/page-header"
import { withCountryCode } from "@/lib/phone"
import { VARIABLES } from "@/lib/quick-reply-vars"
import { btn, card, chip, errorText, field, ghost, ghostSm, helper, iconBtn, inner, label } from "@/lib/ui"
import { businessHours, composeReply, planReply, type AutoReplyConfig } from "@/lib/whatsapp/auto-reply"

/** Na tela as palavras ficam em um campo só, separadas por vírgula. */
type RuleDraft = { id: string; words: string; text: string }
type Draft = Omit<AutoReplyConfig, "keywords" | "testPhones"> & { keywords: RuleDraft[]; testPhones: string }
type View = { config: AutoReplyConfig; ownerName: string; connected: boolean; ready: boolean; paused: boolean; queued: number; sentWeek: number }

const dayNames = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"]
const weekOrder = [1, 2, 3, 4, 5, 6, 0]
const suggestions = [
  { name: "Preço", words: "preço, valor, quanto custa, orçamento", hint: "Ex.: Nossos valores começam em R$ … Me conta o que você precisa que já passo o valor certinho." },
  { name: "Endereço", words: "endereço, onde fica, localização", hint: "Ex.: Ficamos na Rua …, nº … Aqui está o mapa: …" },
  { name: "Pix", words: "pix, chave pix, como pago", hint: "Ex.: Nossa chave Pix é … Depois do pagamento, envie o comprovante por aqui." },
  { name: "Horário", words: "horário, que horas abre, estão abertos", hint: "Ex.: Atendemos de segunda a sexta, das 9h às 18h." },
]
const splitWords = (value: string) => value.split(/[,;\n]/).map(word => word.trim()).filter(Boolean)
const toDraft = (config: AutoReplyConfig): Draft => ({ ...config, testPhones: config.testPhones.join(", "), keywords: config.keywords.map(rule => ({ ...rule, words: rule.words.join(", ") })) })
const toConfig = (draft: Draft): AutoReplyConfig => ({ ...draft, testPhones: splitWords(draft.testPhones).map(withCountryCode), keywords: draft.keywords.map(rule => ({ ...rule, words: splitWords(rule.words) })) })
/** Valor de datetime-local no relógio de Brasília, que é o usado pelas respostas. */
const brasiliaNow = () => new Date().toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" }).slice(0, 16).replace(" ", "T")

async function call(method: string, url: string, body?: unknown) {
  const response = await fetch(url, body ? { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { method, cache: "no-store" })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || "Não foi possível concluir.")
  return data
}

export function AutoReplyBoard() {
  const [view, setView] = useState<View | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saved, setSaved] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")

  const load = useCallback(async () => {
    const data: View = await call("GET", "/api/crm/whatsapp/auto-reply")
    setView(data)
    return data
  }, [])

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    let first = true
    async function poll() {
      try {
        const data = await load()
        // Só a primeira leitura preenche o formulário: as seguintes não apagam o que está sendo digitado.
        if (active && first) { setDraft(toDraft(data.config)); setSaved(JSON.stringify(toDraft(data.config))); first = false }
      } catch (e) { if (active && first) setError(e instanceof Error ? e.message : "Falha na consulta") }
      if (active) timer = setTimeout(poll, 10000)
    }
    void poll()
    return () => { active = false; clearTimeout(timer) }
  }, [load])

  const dirty = draft !== null && JSON.stringify(draft) !== saved
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [dirty])

  async function run(task: () => Promise<unknown>, message: string) {
    setBusy(true); setError(""); setNotice("")
    try { await task(); await load(); setNotice(message) }
    catch (e) { setError(e instanceof Error ? e.message : "Não foi possível concluir.") }
    finally { setBusy(false) }
  }
  const save = (next: Draft, message: string) => run(async () => {
    await call("PUT", "/api/crm/whatsapp/auto-reply", toConfig(next))
    setDraft(next); setSaved(JSON.stringify(next))
  }, message)
  function release() {
    const others = view?.queued ? `\n\n${view.queued} mensagem(ns) que já estão na fila também poderão sair.` : ""
    if (confirm(`Liberar os envios do WhatsApp?${others}`)) void run(() => call("POST", "/api/crm/whatsapp", { action: "resume" }), "Envios liberados.")
  }

  if (!view || !draft) return <div className="vs-stack">
    <PageHeader title="Respostas automáticas" />
    {error ? <p role="alert" style={errorText}>{error}</p> : <p>Carregando…</p>}
  </div>

  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch })
  const setDay = (index: number, patch: Partial<Draft["days"][number]>) => set({ days: draft.days.map((day, i) => i === index ? { ...day, ...patch } : day) })
  const setRule = (id: string, patch: Partial<RuleDraft>) => set({ keywords: draft.keywords.map(rule => rule.id === id ? { ...rule, ...patch } : rule) })
  const on = view.config.enabled
  const situation = !on ? { tone: "mute" as const, text: "Desligadas" }
    : view.ready ? { tone: "ok" as const, text: view.config.audience === "test" ? "Respondendo só aos números de teste" : view.config.audience === "contacts" ? "Respondendo a quem está em Contatos" : "Respondendo a todos" }
    : !view.connected ? { tone: "late" as const, text: "Ligadas, mas o WhatsApp está desconectado" }
    : { tone: "wait" as const, text: "Ligadas, mas os envios estão pausados" }

  return <div className="vs-stack">
    <PageHeader title="Respostas automáticas" subtitle="Quem escreve recebe resposta na hora. Quando você entra na conversa, a resposta automática fica quieta." />
    {error && <p role="alert" style={errorText}>{error}</p>}
    {notice && <p role="status" style={{ color: "var(--ok-text)", fontSize: 13, margin: 0 }}>{notice}</p>}

    <section style={{ ...card, padding: 20 }} aria-label="Situação">
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
        <span role="status" style={{ ...chip(situation.tone), whiteSpace: "normal" }}>{situation.text}</span>
        <span style={{ ...helper, margin: 0, flex: "1 1 200px" }}>{view.sentWeek} {view.sentWeek === 1 ? "resposta enviada" : "respostas enviadas"} nos últimos 7 dias</span>
        {on && view.connected && view.paused && <button type="button" disabled={busy} style={btn} onClick={release}>Liberar envios</button>}
        {on && !view.connected && <Link href="/dashboard/whatsapp#conexao-servidor" style={{ ...btn, textDecoration: "none" }}>Conectar WhatsApp</Link>}
        <button type="button" disabled={busy} style={on ? ghost : btn} onClick={() => void save({ ...draft, enabled: !on }, on ? "Respostas automáticas desligadas." : "Respostas automáticas ligadas.")}>{on ? "Desligar" : "Salvar e ligar"}</button>
      </div>
      {!on && <p style={helper}>Antes de ligar, revise os textos e use o teste no fim da página. Nada é enviado enquanto estiver desligado.</p>}
    </section>

    <section style={{ ...card, padding: 20 }} aria-labelledby="ar-who">
      <h2 id="ar-who" style={{ margin: "0 0 10px", fontSize: 16 }}>Quem recebe</h2>
      {([["test", "Só os meus números de teste"], ["contacts", "Só quem já está em Contatos"], ["all", "Todo mundo que escrever"]] as const).map(([value, text]) =>
        <label key={value} style={{ display: "block", marginBottom: 8 }}><input type="radio" name="audience" checked={draft.audience === value} onChange={() => set({ audience: value })} /> {text}</label>)}
      {draft.audience === "test" && <label>Números de teste, com DDD<input value={draft.testPhones} maxLength={200} inputMode="tel" placeholder="(11) 99999-0000" onChange={e => set({ testPhones: e.target.value })} style={field} /></label>}
      {draft.audience === "test"
        ? <p style={helper}>Comece por aqui. Use outro celular, não o número conectado; para mais de um, separe por vírgula. Cada vez que você salva, o teste recomeça e as boas-vindas saem de novo.</p>
        : draft.audience === "all"
        ? <p style={helper}>Números novos entram em Contatos como lead. Isso vale também para amigos e família: importe suas conversas pelo plugin antes de ligar e use “Bloquear envios”, em WhatsApp e envios, para quem não deve receber.</p>
        : <p style={helper}>Quem ainda não está em Contatos não recebe resposta. As boas-vindas não se aplicam nesta opção.</p>}
    </section>

    <section style={{ ...card, padding: 20 }} aria-labelledby="ar-messages">
      <h2 id="ar-messages" style={{ margin: "0 0 10px", fontSize: 16 }}>Mensagens</h2>
      <label><input type="checkbox" checked={draft.welcome.enabled} onChange={e => set({ welcome: { ...draft.welcome, enabled: e.target.checked } })} /> Boas-vindas no primeiro contato</label>
      <textarea aria-label="Mensagem de boas-vindas" rows={3} maxLength={2000} disabled={!draft.welcome.enabled} value={draft.welcome.text} onChange={e => set({ welcome: { ...draft.welcome, text: e.target.value } })} style={{ ...field, marginTop: 8 }} />
      <label style={{ display: "block", marginTop: 16 }}><input type="checkbox" checked={draft.away.enabled} onChange={e => set({ away: { ...draft.away, enabled: e.target.checked } })} /> Aviso fora do horário</label>
      <textarea aria-label="Mensagem fora do horário" rows={3} maxLength={2000} disabled={!draft.away.enabled} value={draft.away.text} onChange={e => set({ away: { ...draft.away, text: e.target.value } })} style={{ ...field, marginTop: 8 }} />
      <p style={helper}>O aviso sai uma vez por período fechado. Use {"{volta}"} para informar quando vocês reabrem, por exemplo “amanhã às 09:00”.</p>
      <p style={helper}>Preenchidos sozinhos: {VARIABLES.map(item => item.token).join(", ")}. Sem o nome da pessoa, o espaço some da mensagem.</p>
    </section>

    <section style={{ ...card, padding: 20 }} aria-labelledby="ar-hours">
      <h2 id="ar-hours" style={{ margin: "0 0 10px", fontSize: 16 }}>Horário de atendimento</h2>
      <div style={{ display: "grid", gap: 8 }}>
        {weekOrder.map(index => { const day = draft.days[index]; return <div key={index} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <label style={{ width: 110 }}><input type="checkbox" checked={day.open} onChange={e => setDay(index, { open: e.target.checked })} /> {dayNames[index]}</label>
          {day.open ? <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input type="time" aria-label={`${dayNames[index]}: abre às`} value={day.start} onChange={e => setDay(index, { start: e.target.value })} style={{ ...field, width: 120 }} />
            <span style={{ color: "var(--muted)" }}>até</span>
            <input type="time" aria-label={`${dayNames[index]}: fecha às`} value={day.end} onChange={e => setDay(index, { end: e.target.value })} style={{ ...field, width: 120 }} />
            {day.end <= day.start && <span style={{ ...helper, margin: 0 }}>{day.end === day.start ? "24 horas" : "até o dia seguinte"}</span>}
          </span> : <span style={{ color: "var(--muted)", fontSize: 13 }}>Fechado</span>}
        </div> })}
      </div>
      <button type="button" style={{ ...ghostSm, marginTop: 12 }} onClick={() => set({ days: draft.days.map(day => day.open ? { ...day, start: draft.days[1].start, end: draft.days[1].end } : day) })}>Usar o horário de segunda em todos os dias abertos</button>
      <p style={helper}>Horário de Brasília. Feriados não são reconhecidos: feche o dia aqui e reabra depois.</p>
    </section>

    <section style={{ ...card, padding: 20 }} aria-labelledby="ar-keywords">
      <h2 id="ar-keywords" style={{ margin: "0 0 4px", fontSize: 16 }}>Respostas por palavra-chave</h2>
      <p style={{ ...helper, marginBottom: 12 }}>Quando a mensagem tiver uma destas palavras, a resposta sai em qualquer horário. Acentos e maiúsculas não importam. Se duas combinarem, vale a primeira da lista. A mesma resposta não se repete para a pessoa por 6 horas.</p>
      {draft.keywords.map((rule, index) => <div key={rule.id} style={{ ...inner, padding: 14, marginBottom: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <label htmlFor={`words-${rule.id}`} style={{ ...label, margin: 0, flex: 1 }}>Palavras ou frases, separadas por vírgula</label>
          <button type="button" style={iconBtn} aria-label={`Excluir resposta ${index + 1}`} onClick={() => set({ keywords: draft.keywords.filter(item => item.id !== rule.id) })}><Trash2 size={15} /></button>
        </div>
        <input id={`words-${rule.id}`} value={rule.words} maxLength={600} onChange={e => setRule(rule.id, { words: e.target.value })} style={{ ...field, marginTop: 4 }} />
        <label htmlFor={`text-${rule.id}`} style={label}>Resposta</label>
        <textarea id={`text-${rule.id}`} rows={3} maxLength={2000} value={rule.text} placeholder={suggestions.find(item => item.words === rule.words)?.hint ?? "Escreva a resposta"} onChange={e => setRule(rule.id, { text: e.target.value })} style={field} />
      </div>)}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {suggestions.filter(item => !draft.keywords.some(rule => rule.words === item.words)).map(item => <button key={item.name} type="button" disabled={draft.keywords.length >= 20} style={ghostSm} onClick={() => set({ keywords: [...draft.keywords, { id: crypto.randomUUID(), words: item.words, text: "" }] })}><Plus size={12} /> {item.name}</button>)}
        <button type="button" disabled={draft.keywords.length >= 20} style={ghostSm} onClick={() => set({ keywords: [...draft.keywords, { id: crypto.randomUUID(), words: "", text: "" }] })}><Plus size={12} /> Outra</button>
      </div>
    </section>

    <section style={{ ...card, padding: 20 }} aria-labelledby="ar-human">
      <h2 id="ar-human" style={{ margin: "0 0 10px", fontSize: 16 }}>Quando você atende</h2>
      <label style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>Depois que você responde, ficar em silêncio por
        <input type="number" min={5} max={1440} value={draft.humanPauseMinutes || ""} onChange={e => set({ humanPauseMinutes: Number(e.target.value) })} style={{ ...field, width: 90 }} /> minutos</label>
      <p style={helper}>Vale para respostas pelo celular, pelo WhatsApp Web ou pelo CRM.</p>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 14 }}>
        <label><input type="checkbox" checked={draft.waiting.enabled} onChange={e => set({ waiting: { ...draft.waiting, enabled: e.target.checked } })} /> Avisar no menu quando um cliente esperar mais de</label>
        <input type="number" aria-label="Minutos de espera para avisar" min={5} max={1440} disabled={!draft.waiting.enabled} value={draft.waiting.minutes || ""} onChange={e => set({ waiting: { ...draft.waiting, minutes: Number(e.target.value) } })} style={{ ...field, width: 90 }} /> minutos
      </div>
      <p style={helper}>Resposta automática não conta como atendimento: o cliente continua esperando por você. Este aviso funciona mesmo com as respostas desligadas, desde que o WhatsApp esteja conectado.</p>
    </section>

    <Simulator draft={draft} ownerName={view.ownerName} />

    <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
      <button type="button" disabled={busy || !dirty} style={btn} onClick={() => void save({ ...draft, enabled: on }, "Alterações salvas.")}>Salvar alterações</button>
      {dirty && <span role="status" style={{ ...helper, margin: 0 }}>Há alterações ainda não salvas.</span>}
      {error && <span role="alert" style={{ ...errorText, margin: 0 }}>{error}</span>}
      {notice && !dirty && <span aria-hidden="true" style={{ color: "var(--ok-text)", fontSize: 13 }}>{notice}</span>}
    </div>
  </div>
}

/** Usa as mesmas regras do envio real, sem enviar nada. */
function Simulator({ draft, ownerName }: { draft: Draft; ownerName: string }) {
  const [text, setText] = useState("Oi, qual o valor?")
  const [when, setWhen] = useState(brasiliaNow)
  const [isNew, setIsNew] = useState(true)
  const result = useMemo(() => {
    // Horário de Brasília, sem horário de verão desde 2019.
    const at = new Date(`${when}:00-03:00`)
    if (!Number.isFinite(at.getTime()) || draft.days.some(day => !day.start || !day.end)) return null
    const config = toConfig(draft)
    const plan = planReply(config, { text, at, isNew: isNew && draft.audience === "all" })
    const reply = isNew && draft.audience === "contacts" ? "" : composeReply(config, plan, { contactName: "Mariana Souza", contactPhone: "5511999990000", myName: ownerName, now: at })
    const reasons = [plan.away && "aviso fora do horário", plan.welcome && "boas-vindas", plan.rule && "palavra-chave"].filter(Boolean)
    return { reply, open: businessHours(config.days, at).open, reasons: reasons.join(" + ") }
  }, [draft, ownerName, text, when, isNew])
  return <section style={{ ...card, padding: 20 }} aria-labelledby="ar-test">
    <h2 id="ar-test" style={{ margin: "0 0 4px", fontSize: 16 }}>Testar sem enviar</h2>
    <p style={{ ...helper, marginBottom: 12 }}>Usa o que está na tela, mesmo antes de salvar, com uma cliente fictícia chamada Mariana.</p>
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(220px, 100%), 1fr))", gap: 12 }}>
      <label>Mensagem da cliente<input value={text} maxLength={500} onChange={e => setText(e.target.value)} style={field} /></label>
      <label>Dia e hora<input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} style={field} /></label>
    </div>
    <label style={{ display: "block", margin: "10px 0" }}><input type="checkbox" checked={isNew} onChange={e => setIsNew(e.target.checked)} /> É a primeira vez que ela escreve e não está em Contatos</label>
    <div aria-live="polite" style={{ ...inner, padding: 14 }}>
      {!result ? <p style={{ ...helper, margin: 0 }}>Preencha o dia, a hora e o horário de atendimento.</p> : result.reply
        ? <><p style={{ ...helper, margin: "0 0 8px" }}>{result.open ? "Aberto" : "Fechado"} · {result.reasons}</p><p className="vs-wa-message" style={{ margin: 0, overflowWrap: "anywhere" }}>{result.reply}</p></>
        : <p style={{ ...helper, margin: 0 }}>{result.open ? "Aberto" : "Fechado"} · Nenhuma resposta automática. A mensagem fica esperando por você.</p>}
    </div>
  </section>
}
