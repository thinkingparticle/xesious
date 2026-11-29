// live/soniox.ts stream reconnect, against a fake Soniox that does what its docs say
// (docs.soniox.com/stt/rt/stream-reconnect): a "reconnect" message first, seq on each
// response, pongs, "reconnected" with last_request, missed responses sent again.
import { test, expect, afterAll } from 'bun:test'
import type { ServerWebSocket } from 'bun'
import { SonioxStream, type SonioxMessage } from '../live/soniox'

type Stream = { received: number; audio: number; seq: number; responses: string[]; token: string; refuse?: boolean }
let stream: Stream
let current: ServerWebSocket<unknown> | null = null
let pongs = true, opens = 0, headers: (string | null)[] = []
const fake = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req, srv) {
    headers.push(req.headers.get('authorization'))
    return srv.upgrade(req) ? undefined : new Response('no', { status: 400 })
  },
  websocket: {
    open(ws) { current = ws; opens++ },
    message(ws, m) {
      if (typeof m !== 'string') {
        stream.received++; stream.audio += m.byteLength
        const r = JSON.stringify({ tokens: [{ text: ` w${stream.audio}`, is_final: true, speaker: '1' }], seq: ++stream.seq, total_audio_proc_ms: stream.audio / 32 })
        stream.responses.push(r); ws.send(r)
        return
      }
      if (m === '') { stream.received++; return }
      const o = JSON.parse(m)
      if (o.type === 'ping') { if (pongs) ws.send(JSON.stringify({ type: 'pong', id: o.id })); return }
      if (o.type === 'reconnect') {
        if (stream.refuse || o.reconnect_token !== stream.token) { ws.send(JSON.stringify({ tokens: [], error_code: 400, error_type: 'reconnect_failed', error_message: 'The reconnect token is invalid or expired. Start a new stream.' })); return }
        stream.token = 't' + (Number(stream.token.slice(1)) + 1)
        ws.send(JSON.stringify({ type: 'reconnected', reconnect_token: stream.token, last_request: stream.received }))
        for (const r of stream.responses.slice(o.last_seq)) ws.send(r)
        return
      }
      if (o.model) {   // the config: a new stream
        stream = { received: 0, audio: 0, seq: 0, responses: [], token: 't1' }
        expect(o.enable_reconnect).toBe(true)
        ws.send(JSON.stringify({ type: 'reconnect', reconnect_token: 't1', reconnect_url: `ws://127.0.0.1:${fake.port}/?reconnect=true` }))
        return
      }
      stream.received++   // keepalive, finalize
    },
  },
})
afterAll(() => { void fake.stop(true) })

function make() {
  const got: SonioxMessage[] = [], status: string[] = [], connected: number[] = []
  const s = new SonioxStream({ url: `ws://127.0.0.1:${fake.port}/`, key: 'k', model: 'stt-rt-v6', languages: ['en'] },
    { message: m => got.push(m), connected: n => connected.push(n), status: t => status.push(t), fatal: t => status.push('fatal ' + t) })
  return { s, got, status, connected }
}
const until = async (f: () => boolean, ms = 8000) => { const t = Date.now(); while (!f() && Date.now() - t < ms) await Bun.sleep(20); expect(f()).toBe(true) }
const words = (got: SonioxMessage[]) => got.flatMap(m => m.tokens ?? []).map(t => t.text)

test('a connection cut mid-audio: the same stream goes on, every piece of audio arrives once, missed words come again', async () => {
  const { s, got, status, connected } = make()
  for (let i = 0; i < 5; i++) s.send(new Uint8Array(3200))
  await until(() => stream?.audio === 16000)
  expect(headers.at(-1)).toBe('Bearer k')
  current!.terminate()                                       // no close frame, as a 1006
  for (let i = 0; i < 5; i++) { s.send(new Uint8Array(3200)); await Bun.sleep(30) }   // said while it is away
  await until(() => status.some(t => t.includes('the same stream goes on')))
  for (let i = 0; i < 3; i++) s.send(new Uint8Array(3200))
  await until(() => stream.audio === 13 * 3200)
  await Bun.sleep(200)
  expect(stream.audio).toBe(13 * 3200)                       // none lost, none twice
  expect(connected).toEqual([1])                             // one stream: speaker numbers go on
  expect(headers.at(-1)).toBe('Bearer k')                     // the key goes with the reconnect too
  const w = words(got)
  expect(new Set(w).size).toBe(w.length)                     // a word sent again is not taken twice
  expect(w.length).toBe(13)
  s.close()
}, 15000)

test('pongs stop coming: the connection is taken as gone and picked up again', async () => {
  const { s, status, connected } = make()
  s.send(new Uint8Array(3200))
  await until(() => stream?.audio === 3200)
  const before = opens
  pongs = false
  await until(() => opens > before, 15000)
  pongs = true
  await until(() => status.some(t => t.includes('the same stream goes on')))
  expect(status.some(t => /no pong/.test(t))).toBe(true)
  s.send(new Uint8Array(3200))
  await until(() => stream.audio === 6400)
  expect(connected).toEqual([1])
  s.close()
}, 25000)

test('a stream that cannot be picked up again is started over, with the audio said meanwhile', async () => {
  const { s, status, connected } = make()
  s.send(new Uint8Array(3200))
  await until(() => stream?.audio === 3200)
  stream.refuse = true
  current!.terminate()
  s.send(new Uint8Array(3200)); s.send(new Uint8Array(3200))
  await until(() => connected.length === 2)
  expect(status.some(t => t.includes('starting a new one'))).toBe(true)
  await until(() => stream.audio === 6400)                     // the new stream: the two pieces Soniox never got to
  await Bun.sleep(200); expect(stream.audio).toBe(6400)
  s.close()
}, 30000)
