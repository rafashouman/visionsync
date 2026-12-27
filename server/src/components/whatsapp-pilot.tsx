"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { PageHeader } from "@/components/page-header"
import { btn, card, chip, errorText, field, ghost, helper, inner } from "@/lib/ui"
import { defaults, type PilotConfig } from "@/lib/whatsapp/policy"
import type { QuickReplyView } from "@/lib/quick-replies"

type JobView = { _id: string; name: string; phone: string; kind: string; text: string; dueAt: string; status: string; reason?: string; checkedAt?: string; attachment?: { type: string; asVoiceNote: boolean; replyId: string } }
type View = { config: PilotConfig; state: string; desired: boolean; workerOnline: boolean; heartbeat: string | null; phone?: string; qr: string | null; jobs: JobView[]; nextCursor: string | null; queueHealth: { review: number; queued: number; overdue: number; uncertain: number; unreviewed: number; expired: number }; contacts: { _id: string; name: string; phone: string }[]; exclusions: string[] }
const statusNames: Record<string, string> = { review: "Aguardando aprovação", queued: "Na fila", sending: "Enviando", submitted: "Transmitida", delivered: "Entregue", read: "Lida", uncertain: "Resultado incerto: confira a conversa", canceled: "Cancelada", expired: "Expirada" }
const kindNames: Record<string, string> = { birthday: "Aniversário", quote: "Retorno de orçamento", after_sale: "Pós-venda", test: "Teste", quick: "Resposta rápida", scheduled: "Agendamento", charge: "Cobrança", auto: "Resposta automática" }
async function request(body?: unknown, filters?: URLSearchParams) {
  const response = await fetch(`/api/crm/whatsapp${filters?.size ? `?${filters}` : ""}`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || "Falha na conexão")
  return data
}

/** Situação da conexão em linguagem de quem usa, com o que fazer em cada caso. */
function describeConnection(view: View | null): { title: string; help: string } {
  if (!view) return { title: "WhatsApp", help: "Consultando a conexão…" }
  const known: Record<string, { title: string; help: string }> = {
    connected: { title: "WhatsApp conectado", help: "Mensagens agendadas e automáticas saem pelo seu número." },
    syncing: { title: "Sincronizando o WhatsApp", help: "Recebendo os avisos pendentes antes de liberar os envios. Leva alguns segundos." },
    pairing: { title: "Leia o QR code", help: "Falta vincular o seu celular." },
    reconnecting: { title: "Reconectando o WhatsApp", help: "A conexão caiu e está sendo refeita. Se demorar, gere um novo QR code." },
    logged_out: { title: "WhatsApp desvinculado", help: "O aparelho foi removido no celular. Gere um novo QR code para vincular outra vez." },
    conflict: { title: "Conexão em conflito", help: "O WhatsApp abriu esta sessão em outro lugar. Gere um novo QR code para retomar." },
  }
  // Estes dois encerram a conexão no servidor, então vêm antes do "desconectado" comum.
  if (["logged_out", "conflict"].includes(view.state)) return known[view.state]
  if (!view.desired) return { title: "WhatsApp desconectado", help: "Conecte para enviar mensagens agendadas, respostas automáticas e cobranças sem deixar o navegador aberto." }
  if (!view.workerOnline) return { title: "WhatsApp sem sinal", help: view.heartbeat ? `O serviço de envio não responde desde ${new Date(view.heartbeat).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}. Nada é enviado até ele voltar. Avise quem cuida do servidor.` : "Aguardando o serviço de envio. Se o QR code não aparecer em um minuto, avise quem cuida do servidor." }
  return known[view.state] ?? { title: "Conectando o WhatsApp", help: "Aguarde alguns segundos." }
}

export function WhatsappPilot() {
  const [view, setView] = useState<View | null>(null)
  const [config, setConfig] = useState<PilotConfig>(defaults)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [contactId, setContactId] = useState("")
  const [contactSearch, setContactSearch] = useState("")
  const [kind, setKind] = useState<"quote" | "after_sale" | "test" | "scheduled">("test")
  const [mediaReplies, setMediaReplies] = useState<QuickReplyView[]>([])
  const [replyId, setReplyId] = useState("")
  const [dueAt, setDueAt] = useState("")
  const [searchInput, setSearchInput] = useState("")
  const [search, setSearch] = useState("")
  const [status, setStatus] = useState("")
  const [jobKind, setJobKind] = useState("")
  const [cursors, setCursors] = useState<string[]>([])
  const [loadedHistoryKey, setLoadedHistoryKey] = useState("")
  const historyKey = JSON.stringify([search, status, jobKind, cursors])
  useEffect(() => { void fetch("/api/crm/quick-replies").then(async r => { if (!r.ok) throw new Error(); return r.json() }).then((rows: QuickReplyView[]) => setMediaReplies(rows.filter(r => ["AUDIO", "IMAGE"].includes(r.type) && !r.viewOnce))).catch(() => setError("Não foi possível carregar a biblioteca de mídia.")) }, [])
  const [testText, setTestText] = useState("Teste autorizado do VisionSync.")
  const initialized = useRef(false)
  const scheduleRequest = useRef<string | null>(null)
  const loadSequence = useRef(0)
  const load = useCallback(async () => {
    const sequence = ++loadSequence.current
    const filters = new URLSearchParams()
    if (search) filters.set("q", search)
    if (status) filters.set("status", status)
    if (jobKind) filters.set("kind", jobKind)
    if (cursors.length) filters.set("cursor", cursors[cursors.length - 1])
    const data: View = await request(undefined, filters)
    if (sequence !== loadSequence.current) return
    setView(data)
    setLoadedHistoryKey(historyKey)
    if (!initialized.current) { setConfig(data.config); initialized.current = true }
  }, [search, status, jobKind, cursors, historyKey])
  useEffect(() => {
    let mounted = true
    const sequence = loadSequence
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try { if (mounted) await load() } catch (e) { if (mounted) setError(e instanceof Error ? e.message : "Falha na consulta") }
      if (mounted) timer = setTimeout(poll, 5000)
    }
    void poll()
    return () => { mounted = false; sequence.current++; clearTimeout(timer) }
  }, [load])

  async function act(body: unknown, message: string) {
    setBusy(true); setError(""); setNotice("")
    try { await request(body); await load(); setNotice(message); return true }
    catch (e) { setError(e instanceof Error ? e.message : "Não foi possível concluir"); return false }
    finally { setBusy(false) }
  }
  async function save() {
    // Conexão e pausa têm botões próprios: salvar as regras não muda o estado atual delas.
    if (view) await act({ action: "configure", config: { ...config, enabled: view.config.enabled, paused: view.config.paused } }, "Configurações salvas.")
  }
  const connection = describeConnection(view)
  const ready = Boolean(view?.desired && view.workerOnline && view.state === "connected")
  return <div className="vs-stack">
    <PageHeader title="WhatsApp e envios" subtitle="Conecte seu número e acompanhe o que sai por ele." />
    <p style={helper}>A conexão usa um método não oficial do WhatsApp. Comece com poucas mensagens e só para quem espera ouvir você.</p>
    <nav className="vs-wa-shortcuts" aria-label="Atalhos de envios">
      <a href="#fila">Fila e histórico</a><a href="#regras-envio">Aniversário, orçamento e pós-venda</a><a href="#preparar-envio">Preparar mensagem</a>
    </nav>
    {error && <p role="alert" style={errorText}>{error}</p>}
    {notice && <p role="status" style={{ color: "var(--ok-text)" }}>{notice}</p>}
    {!view && !error && <p>Carregando conexão…</p>}
    <section id="conexao-servidor" style={{ ...card, padding: 20 }} aria-labelledby="wa-connection">
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <h2 id="wa-connection" style={{ margin: 0 }}>{connection.title}</h2>
        {view?.phone && view.desired && <span style={{ color: "var(--muted)" }}>+{view.phone}</span>}
        {view && ready && <span style={chip(view.config.paused ? "wait" : "ok")}>{view.config.paused ? "Envios pausados" : "Envios liberados"}</span>}
      </div>
      <p role="status" style={helper}>{ready && view?.config.paused ? "Nada sai enquanto os envios estiverem pausados. Confira a fila abaixo antes de liberar." : connection.help}</p>
      {!!view?.queueHealth.unreviewed && <p role="alert" style={errorText}>Há {view.queueHealth.unreviewed} envio(s) com resultado incerto ainda não conferido(s). Confira as conversas antes de enviar novamente.</p>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
        {ready && view?.config.paused && <button disabled={busy} style={btn} onClick={() => void act({ action: "resume" }, "Envios liberados.")}>Liberar envios</button>}
        {view && !ready && view.state !== "syncing" && <button disabled={busy} style={btn} onClick={() => void act({ action: "connect" }, "Conexão solicitada. O QR code aparece aqui em instantes.")}>{view.desired ? "Gerar novo QR code" : "Conectar WhatsApp"}</button>}
        {view && !view.config.paused && <button disabled={busy} style={ghost} onClick={() => void act({ action: "pause" }, "Envios pausados.")}>Pausar todos os envios</button>}
        {view?.desired && <button disabled={busy} style={ghost} onClick={() => { if (confirm("Desconectar o WhatsApp? Os envios param e será preciso ler o QR code de novo.")) void act({ action: "disconnect" }, "WhatsApp desconectado e envios pausados.") }}>Desconectar</button>}
      </div>
      {view?.qr && <div style={{ marginTop: 16 }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={view.qr} alt="QR code privado para vincular o seu WhatsApp" width={280} height={280} style={{ maxWidth: "100%", height: "auto", borderRadius: 12 }} />
        <p style={helper}>No celular, abra o WhatsApp: Aparelhos conectados → Conectar um aparelho. O código se renova sozinho enquanto esta tela estiver aberta.</p>
      </div>}
    </section>
    <section id="fila" style={{ ...card, padding: 20 }} aria-labelledby="wa-queue">
      <h2 id="wa-queue" style={{ marginTop: 0 }}>Fila e histórico</h2>
      {view && <div className="vs-wa-counts" aria-label="Resumo da fila">
        <button type="button" onClick={() => { setCursors([]); setSearch(""); setSearchInput(""); setJobKind(""); setStatus("review") }}><strong>{view.queueHealth.review}</strong><span>Aguardando aprovação</span></button>
        <button type="button" onClick={() => { setCursors([]); setSearch(""); setSearchInput(""); setJobKind(""); setStatus("queued") }}><strong>{view.queueHealth.queued}</strong><span>Na fila</span></button>
        <button type="button" onClick={() => { setCursors([]); setSearch(""); setSearchInput(""); setJobKind(""); setStatus("uncertain") }}><strong>{view.queueHealth.uncertain}</strong><span>Resultados incertos · {view.queueHealth.unreviewed} sem conferência</span></button>
      </div>}
      <p style={helper}>Transmitida não significa entregue. Resultado incerto não é reenviado automaticamente. Pausar não desfaz um envio que já começou.</p>
      <form onSubmit={event => { event.preventDefault(); setCursors([]); setSearch(searchInput.trim()) }} style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12, alignItems: "end" }}>
        <label>Buscar nome, telefone ou mensagem<input value={searchInput} maxLength={100} onChange={event => setSearchInput(event.target.value)} style={field} /></label>
        <button type="submit" style={ghost}>Buscar</button>
        {(search || status || jobKind) && <button type="button" style={ghost} onClick={() => { setSearchInput(""); setSearch(""); setStatus(""); setJobKind(""); setCursors([]) }}>Limpar filtros</button>}
        <label>Status<select value={status} onChange={event => { setCursors([]); setStatus(event.target.value) }} style={field}><option value="">Todos</option>{Object.entries(statusNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
        <label>Tipo<select value={jobKind} onChange={event => { setCursors([]); setJobKind(event.target.value) }} style={field}><option value="">Todos</option>{Object.entries(kindNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
      </form>
      {view && loadedHistoryKey !== historyKey && <p role="status">Atualizando histórico…</p>}
      {view && loadedHistoryKey === historyKey && view.jobs.length === 0 && <p>Nenhuma mensagem encontrada.</p>}
      {loadedHistoryKey === historyKey && view?.jobs.map(job => <article key={job._id} className="vs-wa-job" style={{ ...inner, padding: 16, marginTop: 12, overflowWrap: "anywhere" }}>
        <div className="vs-wa-job-head"><div><strong>{job.name || job.phone}</strong><p style={helper}>+{job.phone} · {kindNames[job.kind] ?? job.kind}</p></div><span style={chip(job.status === "uncertain" ? "wait" : job.status === "review" ? "wine" : job.status === "delivered" || job.status === "read" ? "ok" : "mute")}>{statusNames[job.status] ?? job.status}</span></div>
        <p style={helper}>Prevista para {new Date(job.dueAt).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })} · Brasília</p>
        {job.attachment && <p>{job.attachment.type === "IMAGE" ? "Imagem" : job.attachment.asVoiceNote ? "Nota de voz" : "Arquivo de áudio"} · {mediaReplies.find(r => r.id === job.attachment?.replyId)?.name ?? "Anexo da biblioteca"}</p>}
        {job.text && <p className="vs-wa-message">{job.text}</p>}
        {job.reason && <p style={helper}>{job.reason}</p>}
        {job.status === "uncertain" && job.checkedAt && <p style={helper}>Conferida em {new Date(job.checkedAt).toLocaleString("pt-BR")}; a entrega não foi confirmada pelo aplicativo.</p>}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>{job.status === "review" && <button disabled={busy} style={btn} onClick={() => void act({ action: "approve", id: job._id }, "Aprovada. Sai assim que os envios estiverem liberados.")}>Aprovar envio</button>}{["review", "queued"].includes(job.status) && <button disabled={busy} style={ghost} onClick={() => void act({ action: "cancel", id: job._id }, "Mensagem cancelada.")}>Cancelar</button>}{job.status === "uncertain" && !job.checkedAt && <button disabled={busy} style={ghost} onClick={() => void act({ action: "acknowledge", id: job._id }, "Marcada como conferida. O resultado continua incerto.")}>Marcar como conferida</button>}</div>
      </article>)}
      {view && <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 12 }}><button type="button" disabled={busy || loadedHistoryKey !== historyKey || cursors.length === 0} style={ghost} onClick={() => setCursors(current => current.slice(0, -1))}>Mais recentes</button><span>Página {cursors.length + 1}</span><button type="button" disabled={busy || loadedHistoryKey !== historyKey || !view.nextCursor} style={ghost} onClick={() => { if (view.nextCursor) setCursors(current => [...current, view.nextCursor!]) }}>Mais antigas</button></div>}
    </section>
    <details id="regras-envio" style={{ ...card, padding: 20 }}>
      <summary className="vs-wa-summary">Aniversário, orçamento e pós-venda <span>Regras, textos e mídia</span></summary>
      <section style={{ display: "grid", gap: 14, marginTop: 16 }} aria-label="Configurações de envio">
      <label><input type="checkbox" checked={config.automatic} onChange={e => setConfig({ ...config, automatic: e.target.checked })} /> Enviar sem pedir minha aprovação</label>
      <p style={helper}>Desmarcado: as mensagens são preparadas para aprovação. Testes sempre exigem aprovação. Mensagens já preparadas mantêm seu texto; alterar o modelo vale para as próximas.</p>
      <label><input type="checkbox" checked={config.birthday} onChange={e => setConfig({ ...config, birthday: e.target.checked })} /> Aniversários, uma vez por ano, a partir das 9h</label>
      <label>Mensagem de aniversário<textarea rows={3} value={config.birthdayText} maxLength={2000} onChange={e => setConfig({ ...config, birthdayText: e.target.value })} style={field} /></label>
      <label><input type="checkbox" checked={config.quote} onChange={e => setConfig({ ...config, quote: e.target.checked })} /> Retorno de orçamento</label>
      <label>Dias após marcar orçamento enviado<input type="number" min={1} max={30} value={config.quoteDays} onChange={e => setConfig({ ...config, quoteDays: Number(e.target.value) })} style={field} /></label>
      <label>Mensagem de retorno<textarea rows={3} value={config.quoteText} maxLength={2000} onChange={e => setConfig({ ...config, quoteText: e.target.value })} style={field} /></label>
      <label><input type="checkbox" checked={config.afterSale} onChange={e => setConfig({ ...config, afterSale: e.target.checked })} /> Pós-venda</label>
      <label>Dias após marcar serviço concluído<input type="number" min={1} max={90} value={config.afterSaleDays} onChange={e => setConfig({ ...config, afterSaleDays: Number(e.target.value) })} style={field} /></label>
      <label>Mensagem de pós-venda<textarea rows={3} value={config.afterSaleText} maxLength={2000} onChange={e => setConfig({ ...config, afterSaleText: e.target.value })} style={field} /></label>
      <p style={helper}>Personalização: {"{primeiro_nome}"} e {"{nome}"}. Aniversário depende da data cadastrada no contato. Orçamentos são cancelados se o cliente responder ou o negócio for encerrado.</p>
      {([{ key: "birthdayReplyId", label: "Mídia de aniversário" }, { key: "quoteReplyId", label: "Mídia do retorno de orçamento" }, { key: "afterSaleReplyId", label: "Mídia de pós-venda" }] as const).map(item => <label key={item.key}>{item.label}<select value={config[item.key] || ""} onChange={e => setConfig({ ...config, [item.key]: e.target.value || null })} style={field}><option value="">Somente texto</option>{mediaReplies.map(r => <option key={r.id} value={r.id}>{r.name} ({r.type === "AUDIO" ? "Áudio" : "Imagem"})</option>)}</select></label>)}
      <p style={helper}>Imagem usa o texto como legenda. Áudio substitui o texto; para nota de voz, use OGG/Opus e marque a opção na resposta rápida. MP3 pode ser enviado como arquivo de áudio.</p>
      <button disabled={busy || !view} style={{ ...btn, justifySelf: "start" }} onClick={() => void save()}>Salvar configurações</button>
      </section>
    </details>
    <details id="preparar-envio" style={{ ...card, padding: 20 }}>
      <summary className="vs-wa-summary">Preparar mensagem ou registrar evento <span>Agendamentos, testes e eventos</span></summary>
      <section style={{ display: "grid", gap: 12, marginTop: 16 }} aria-label="Preparar mensagem ou registrar evento">
      <label>Buscar contato<input value={contactSearch} onChange={e => setContactSearch(e.target.value)} placeholder="Nome ou telefone" style={field} /></label>
      <label>Contato<select value={contactId} onChange={e => { setContactId(e.target.value); scheduleRequest.current = null }} style={field}><option value="">Selecione</option>{view?.contacts.filter(c => {
        const q = contactSearch.trim().toLocaleLowerCase("pt-BR")
        const digits = q.replace(/\D/g, "")
        return c._id === contactId || !q || c.name.toLocaleLowerCase("pt-BR").includes(q) || (digits && !/[^\d\s()+.\-]/.test(q) && c.phone.includes(digits))
      }).map(c => <option key={c._id} value={c._id}>{c.name} · {c.phone}</option>)}</select></label>
      <label>Ação<select value={kind} onChange={e => { setKind(e.target.value as typeof kind); scheduleRequest.current = null }} style={field}><option value="scheduled">Agendar texto, áudio ou imagem</option><option value="test">Preparar mensagem de teste</option><option value="quote">Marcar orçamento enviado</option><option value="after_sale">Marcar serviço concluído</option></select></label>
      {(kind === "test" || kind === "scheduled") && <label>Mensagem / legenda de imagem<textarea value={testText} maxLength={2000} rows={2} onChange={e => { setTestText(e.target.value); scheduleRequest.current = null }} style={field} /></label>}
      <label>Áudio ou imagem opcional<select value={replyId} onChange={e => { setReplyId(e.target.value); scheduleRequest.current = null }} style={field}><option value="">Usar texto ou mídia da regra</option>{mediaReplies.map(r => <option key={r.id} value={r.id}>{r.name} ({r.type === "AUDIO" ? "Áudio" : "Imagem"})</option>)}</select></label>
      {kind === "scheduled" && <label>Data e hora (horário do seu aparelho)<input type="datetime-local" value={dueAt} onChange={e => { setDueAt(e.target.value); scheduleRequest.current = null }} style={field} /></label>}
      <p style={helper}>Registre somente eventos reais. Orçamento e pós-venda são agendados conforme as regras salvas. Teste exige aprovação individual.</p>
      <button disabled={busy || !contactId} style={{ ...btn, justifySelf: "start" }} onClick={async () => {
        if (kind === "scheduled" && (!dueAt || !Number.isFinite(new Date(dueAt).getTime()))) { setError("Informe uma data e hora válidas."); return }
        scheduleRequest.current ??= crypto.randomUUID()
        if (await act({ action: "schedule", contactId, kind, requestId: scheduleRequest.current, ...(replyId ? { replyId } : {}), ...(kind === "scheduled" ? { dueAt: new Date(dueAt).toISOString() } : {}), ...(["test", "scheduled"].includes(kind) ? { text: testText } : {}) }, "Mensagem preparada. Confira a fila acima.")) scheduleRequest.current = null
      }}>Preparar mensagem / registrar evento</button>
      {view?.contacts.filter(c => c._id === contactId).map(c => <div key={c._id} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}><span>{c.name}: {view.exclusions.includes(c.phone) ? "envios bloqueados" : "envios permitidos"}</span><button disabled={busy} style={ghost} onClick={() => void act({ action: view.exclusions.includes(c.phone) ? "include" : "exclude", phone: c.phone }, "Preferência atualizada.")}>{view.exclusions.includes(c.phone) ? "Reautorizar" : "Bloquear envios"}</button></div>)}
      </section>
    </details>

  </div>
}
