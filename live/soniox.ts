// live/soniox.ts — streaming speech-to-text with Soniox, for the live page.
//
// The page sends the mic as 16 kHz mono 16-bit PCM to our server, and the server
// streams it on to Soniox (so the key never leaves the server, and every call can be
// recorded and replayed). Soniox answers with words as they are recognised: each
// carries a speaker number (people are told apart, not identified), the language,
// and its place in the audio. Words come "pending" first, are re-sent until they are
// final, and `<end>` (Soniox heard the end of speech) or `<fin>` (the end we asked for
// with a finalize) closes a piece.
//
// Protocol checked against the real service on 2026-11-13 (stt-rt-v6): the first
// message is the config with the api_key; then binary audio; {"type":"finalize"};
// {"type":"keepalive"}; an empty frame ends the stream.

export const SONIOX_URL = 'wss://stt-rt.soniox.com/transcribe-websocket'

export type Token = { text: string; start_ms?: number; end_ms?: number; is_final?: boolean; speaker?: string | null; language?: string | null; confidence?: number }
// confidence: the mean of Soniox's per-word confidence (0–1), when it gave one.
export type Turn = { speaker: string | null; text: string; language?: string | null; confidence?: number }
export type SonioxMessage = { tokens?: Token[]; total_audio_proc_ms?: number; final_audio_proc_ms?: number; finished?: boolean; error_code?: number; error_message?: string; error_type?: string }

// Words in order, grouped by who said them.
export function splitTurns(tokens: Token[]): Turn[] {
  const out: (Turn & { confs: number[] })[] = []
  for (const t of tokens) {
    if (!t.text || t.text === '<end>' || t.text === '<fin>') continue
    const sp = t.speaker ?? null
    let last = out[out.length - 1]
    if (last && last.speaker === sp) { last.text += t.text; if (!last.language && t.language) last.language = t.language }
    else out.push(last = { speaker: sp, text: t.text, language: t.language ?? null, confs: [] })
    if (typeof t.confidence === 'number' && /[\p{L}\p{N}]/u.test(t.text)) last.confs.push(t.confidence)
  }
  return out.map(({ confs, ...t }) => {
    const turn: Turn = { ...t, text: t.text.trim() }
    if (confs.length) turn.confidence = Math.round(confs.reduce((a, b) => a + b, 0) / confs.length * 100) / 100
    return turn
  }).filter(t => t.text)
}

// Keeps the words of the piece being spoken, and says when a piece is done.
export class TokenTracker {
  private final: Token[] = []
  private pending: Token[] = []
  processedMs = 0
  // Words that start before this (audio ms) are dropped: what was said in a false wake.
  private dropMs = 0

  push(m: SonioxMessage): { live: Turn[]; done: Turn[] | null; finalized: boolean } {
    this.processedMs = Math.max(this.processedMs, m.total_audio_proc_ms || 0)
    let finished = false, finalized = false
    const pending: Token[] = []
    for (const t of m.tokens || []) {
      if (t.text === '<end>' || t.text === '<fin>') { finished = true; finalized ||= t.text === '<fin>' }
      else if (this.dropped(t)) continue
      else if (t.is_final) this.final.push(t)
      else pending.push(t)
    }
    this.pending = pending   // pending words are re-sent in full every time
    let done: Turn[] | null = null
    if (finished) { done = splitTurns(this.final); this.final = [] }
    return { live: splitTurns([...this.final, ...this.pending]), done, finalized }
  }

  // Where the last word in the open piece ends (audio ms): anyone's, this speaker's,
  // or (except) anyone else's. null when there is none.
  openWordEnd(speaker?: string, except = false): number | null {
    let end: number | null = null
    for (const t of [...this.final, ...this.pending]) {
      if (!t.text.trim() || typeof t.end_ms !== 'number') continue
      if (speaker !== undefined && (except ? t.speaker === speaker : t.speaker !== speaker)) continue
      end = Math.max(end ?? 0, t.end_ms)
    }
    return end
  }
  // The open piece's words, as said so far.
  openText(): string { return [...this.final, ...this.pending].map(t => t.text).join('').trim() }
  // How long nobody has said a word while the piece stays open (audio ms); null if
  // the open piece is empty.
  silenceMs(): number | null {
    const end = this.openWordEnd()
    return end === null ? null : this.processedMs - end
  }
  // How long that speaker has been quiet while the piece stays open (someone else is
  // still talking), in audio ms; null if they have no words in it.
  quietMs(speaker: string): number | null {
    const end = this.openWordEnd(speaker)
    return end === null ? null : this.processedMs - end
  }
  // Forget the words said before audio ms `ms`, and any of them Soniox sends later.
  dropBefore(ms: number): void {
    this.dropMs = Math.max(this.dropMs, ms)
    this.final = this.final.filter(t => !this.dropped(t)); this.pending = this.pending.filter(t => !this.dropped(t))
  }
  private dropped(t: Token): boolean { return (t.start_ms ?? t.end_ms ?? Infinity) < this.dropMs }
  reset(): void { this.final = []; this.pending = []; this.processedMs = 0; this.dropMs = 0 }
}

export type SonioxConfig = { url?: string; key: string; model: string; languages: string[]; endpointMs?: number; terms?: string[] }
export function configMessage(c: SonioxConfig): Record<string, unknown> {
  const m: Record<string, unknown> = {
    api_key: c.key, model: c.model, audio_format: 'pcm_s16le', sample_rate: 16000, num_channels: 1,
    language_hints: c.languages, enable_speaker_diarization: true, enable_language_identification: true,
    enable_endpoint_detection: !!c.endpointMs,
  }
  if (c.endpointMs) m.max_endpoint_delay_ms = Math.min(3000, Math.max(500, c.endpointMs))
  if (c.terms?.length) m.context = { terms: c.terms }
  return m
}

type Handlers = {
  message: (m: SonioxMessage) => void
  // A new stream: speaker numbers start over. (A stream carried on after a drop is not one.)
  connected: (n: number) => void
  status: (s: string) => void
  // Retrying won't help (bad key, no balance): the stream has stopped.
  fatal: (s: string) => void
}

const KEEPALIVE_MS = 8000
const MAX_QUEUED_BYTES = 16000 * 2 * 15   // 15 s of audio while (re)connecting
// Stream reconnect (docs.soniox.com/stt/rt/stream-reconnect): Soniox keeps a stream one
// idle timeout (20 s) after its connection drops. We ping every quarter of that; a pong
// later than PONG_LATE_MS means the connection is gone. Each attempt gets ATTEMPT_MS.
const PING_MS = 5000, PONG_LATE_MS = 6000, ATTEMPT_MS = 5000, RECONNECT_WINDOW_MS = 18_000

// One Soniox stream for a call, opened on the first audio. When Soniox offers stream
// reconnect (its "reconnect" message, sent first), a dropped connection is picked up
// again on a new one: what we sent that Soniox hadn't confirmed (by a pong) is sent
// again, and the words and speaker numbers go on. Without it, or when that fails, a
// new stream with backoff. Audio sent while it connects is queued (up to 15 s).
export class SonioxStream {
  private ws: WebSocket | null = null
  private open = false
  private closed = false
  private queue: (Uint8Array | string)[] = []
  private queued = 0
  private lastSent = 0
  private keepalive: ReturnType<typeof setInterval> | null = null
  private backoff = 1000
  private connections = 0
  private sentBytes = 0
  // stream reconnect: our messages numbered (no pings) and kept until a pong confirms them
  private token = ''; private url = ''; private lastSeq = 0
  private reqNo = 0; private sentLog: { n: number; m: Uint8Array | string; end?: number }[] = []; private procMs = 0
  private pings = new Map<number, { at: number; req: number }>(); private pingId = 0
  private lastPing = 0; private droppedAt = 0; private attempt: ReturnType<typeof setTimeout> | null = null
  // How much audio this stream has been sent (ms): where Soniox's word times are now.
  get sentMs(): number { return Math.round(this.sentBytes / 32) }

  constructor(private c: SonioxConfig, private h: Handlers) {}
  // Words to expect, sent when it next connects.
  setTerms(terms: string[]): void { this.c = { ...this.c, terms } }

  send(pcm: Uint8Array): void {
    if (this.closed) return
    if (!this.ws && !this.droppedAt) this.connect()
    if (this.open) { this.wire(pcm); this.sentBytes += pcm.byteLength; return }
    if (this.token) { this.number(pcm); this.sentBytes += pcm.byteLength; return }   // goes when the stream is back
    this.queue.push(pcm); this.queued += pcm.byteLength
    while (this.queued > MAX_QUEUED_BYTES && this.queue.length) {
      const old = this.queue.shift()!
      if (typeof old !== 'string') this.queued -= old.byteLength
    }
  }
  finalize(): void {
    if (this.closed || (!this.ws && !this.droppedAt)) return
    const m = JSON.stringify({ type: 'finalize' })
    if (this.open) this.wire(m); else if (this.token) this.number(m); else this.queue.push(m)
  }
  close(): void {
    this.closed = true
    if (this.keepalive) clearInterval(this.keepalive)
    if (this.attempt) clearTimeout(this.attempt)
    try { if (this.open) this.ws!.send('') } catch {}
    try { this.ws?.close() } catch {}
  }

  // A message for Soniox: numbered and kept while the stream can be picked up again.
  // Soniox counts every message from the stream's start (not the config, not pings).
  private number(m: Uint8Array | string): void {
    // audio: where it ends on the stream's clock (ms), to know whether Soniox got to it
    this.sentLog.push({ n: ++this.reqNo, m, ...(typeof m !== 'string' ? { end: (this.sentBytes + m.byteLength) / 32 } : {}) })
    // no stream reconnect (yet): nothing will be sent again, keep only the last few
    if (!this.token && this.sentLog.length > 400) this.sentLog.splice(0, this.sentLog.length - 400)
  }
  private wire(m: Uint8Array | string): void {
    this.number(m)
    this.ws!.send(m as string | Uint8Array<ArrayBuffer>); this.lastSent = Date.now()
  }
  private headers(): Record<string, string> { return { authorization: `Bearer ${this.c.key}` } }

  private connect(): void {
    const ws = new WebSocket(this.c.url || SONIOX_URL, { headers: this.headers() } as unknown as string[])
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    ws.onopen = () => {
      ws.send(JSON.stringify({ ...configMessage(this.c), enable_reconnect: true }))
      this.open = true; this.backoff = 1000; this.connections++; this.sentBytes = 0
      this.token = ''; this.url = ''; this.lastSeq = 0; this.reqNo = 0; this.sentLog = []; this.pings.clear(); this.procMs = 0
      this.h.connected(this.connections)
      for (const q of this.queue) { this.wire(q); if (typeof q !== 'string') this.sentBytes += q.byteLength }
      this.queue = []; this.queued = 0; this.lastSent = Date.now()
      this.startTimer()
    }
    this.listen(ws)
  }

  // Keepalive while nothing is sent; with stream reconnect, a ping every PING_MS and a
  // late pong taken as a dropped connection.
  private startTimer(): void {
    if (this.keepalive) return
    this.keepalive = setInterval(() => {
      if (!this.open || !this.ws) return
      if (this.token) {
        const oldest = this.pings.values().next().value
        if (oldest && Date.now() - oldest.at > PONG_LATE_MS) { this.drop(this.ws, `no pong for ${Math.round((Date.now() - oldest.at) / 1000)} s`); return }
        const last = [...this.pings.values()].at(-1)?.at ?? this.lastPing
        if (Date.now() - last >= PING_MS) {
          const id = ++this.pingId
          try { this.ws.send(JSON.stringify({ type: 'ping', id })); this.pings.set(id, { at: Date.now(), req: this.reqNo }); this.lastPing = Date.now() } catch {}
        }
        return
      }
      if (Date.now() - this.lastSent > KEEPALIVE_MS) { try { this.wire(JSON.stringify({ type: 'keepalive' })) } catch {} }
    }, 1000)
  }

  private listen(ws: WebSocket): void {
    ws.onmessage = e => {
      if (ws !== this.ws) return
      let m: SonioxMessage & { type?: string; reconnect_token?: string; reconnect_url?: string; last_request?: number; seq?: number; id?: number }
      try { m = JSON.parse(String(e.data)) } catch { return }
      if (m.type === 'reconnect') { this.token = m.reconnect_token ?? ''; this.url = m.reconnect_url ?? ''; this.lastPing = 0; return }
      if (m.type === 'pong') {
        // a pong: Soniox has every message sent before its ping, so those need not be kept
        const p = typeof m.id === 'number' ? this.pings.get(m.id) : undefined
        if (!p) return
        for (const [id] of this.pings) { this.pings.delete(id); if (id === m.id) break }
        this.sentLog = this.sentLog.filter(x => x.n > p.req)
        return
      }
      if (m.type === 'reconnected') {
        if (m.reconnect_token) this.token = m.reconnect_token
        if (this.attempt) { clearTimeout(this.attempt); this.attempt = null }
        const done = Number(m.last_request) || 0
        this.sentLog = this.sentLog.filter(x => x.n > done)
        const resend = this.sentLog.length, away = Date.now() - this.droppedAt
        this.open = true; this.droppedAt = 0; this.pings.clear(); this.lastPing = 0
        for (const x of this.sentLog) ws.send(x.m as string | Uint8Array<ArrayBuffer>)
        this.lastSent = Date.now()
        this.h.status(`Soniox connection back after ${(away / 1000).toFixed(1)} s: the same stream goes on (${resend} messages sent again)`)
        return
      }
      if (m.error_code || m.error_type) {
        const text = `${m.error_code ?? ''} ${m.error_type ?? ''}: ${m.error_message ?? ''}`.trim()
        if (m.error_type === 'connection_replaced') return
        if (m.error_type === 'reconnect_failed') { this.h.status(`Soniox stream could not be picked up again (${m.error_message ?? ''}): starting a new one`); this.newStream(); return }
        const code = Number(m.error_code)
        if (code >= 400 && code < 500 && code !== 408 && code !== 429) { this.closed = true; this.h.fatal(text) }
        else this.h.status(`Soniox error, reconnecting: ${text}`)
        return
      }
      if (typeof m.seq === 'number') { if (m.seq <= this.lastSeq) return; this.lastSeq = m.seq }
      if (typeof m.total_audio_proc_ms === 'number') this.procMs = Math.max(this.procMs, m.total_audio_proc_ms)
      // responses before a "reconnect" message: a stream without reconnect
      this.h.message(m)
    }
    ws.onclose = e => {
      if (ws !== this.ws) return
      const wasOpen = this.open
      this.open = false
      if (this.closed) { this.ws = null; return }
      if (this.token && (wasOpen || this.droppedAt)) { this.drop(ws, `${e.code}${e.reason ? ` ${e.reason}` : ''}`); return }
      this.ws = null
      this.h.status(`Soniox connection ${wasOpen ? 'lost' : 'refused'} (${e.code}${e.reason ? ` ${e.reason}` : ''}), retrying in ${this.backoff / 1000} s`)
      const wait = this.backoff
      this.backoff = Math.min(this.backoff * 2, 30_000)
      setTimeout(() => { if (!this.closed && !this.ws) this.connect() }, wait)
    }
    ws.onerror = () => {}
  }

  // The connection is gone (closed, or no pong): pick the stream up on a new one, within
  // Soniox's window; then a new stream. Never closed with 1000: that would end the stream.
  private drop(ws: WebSocket, why: string): void {
    const first = !this.droppedAt
    if (first) { this.droppedAt = Date.now(); this.h.status(`Soniox connection lost (${why}): picking the stream up again`) }
    this.open = false
    ws.onmessage = ws.onclose = null
    try { ws.close(4000, 'reconnecting') } catch {}
    this.ws = null
    if (this.attempt) clearTimeout(this.attempt)
    if (Date.now() - this.droppedAt > RECONNECT_WINDOW_MS) { this.h.status('Soniox stream could not be picked up again in time: starting a new one'); this.newStream(); return }
    const next = new WebSocket(this.url, { headers: this.headers() } as unknown as string[])
    next.binaryType = 'arraybuffer'
    this.ws = next
    next.onopen = () => { try { next.send(JSON.stringify({ type: 'reconnect', reconnect_token: this.token, last_seq: this.lastSeq })) } catch {} }
    this.listen(next)
    // each attempt gets ATTEMPT_MS to be "reconnected"
    this.attempt = setTimeout(() => { this.attempt = null; if (this.ws === next && !this.open) this.drop(next, 'no answer') }, ATTEMPT_MS)
  }

  // Start over: a new stream (new speaker numbers). What was never sent goes on it.
  private newStream(): void {
    if (this.attempt) { clearTimeout(this.attempt); this.attempt = null }
    const old = this.ws; this.ws = null; this.open = false
    if (old) { old.onmessage = old.onclose = null; try { old.close(4000, 'new stream') } catch {} }
    // the audio Soniox hadn't got to (past what it said it processed): it starts the new stream
    const unsent = this.droppedAt ? this.sentLog.filter(x => x.end !== undefined && x.end > this.procMs).map(x => x.m) : []
    this.queue = unsent.slice(-Math.ceil(MAX_QUEUED_BYTES / 3200)); this.queued = this.queue.reduce((n, q) => n + (typeof q === 'string' ? 0 : q.byteLength), 0)
    this.token = ''; this.droppedAt = 0; this.sentLog = []
    if (!this.closed) this.connect()
  }
}
