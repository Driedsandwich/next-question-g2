import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { AudioEvent, OsEventTypeList, Sys_ItemEvent, type EvenAppBridge, type EvenHubEvent } from '@evenrealities/even_hub_sdk'
import type { ServerState } from '../src/api.ts'

const first: ServerState = {
  version: 1, now: 0, mode: 'question',
  session: { status: 'live', minutes: 30, minutesLeft: 30, startedAt: 0, endsAt: 1800000 },
  head: { id: 'q1', text: 'Who funds the foundation?', votes: 1 },
  position: 1, total: 2, counts: { open: 2, answered: 0, collected: 2 },
  answered: null, ended: null,
}
const second: ServerState = {
  ...first, version: 2, head: { id: 'q2', text: 'When is the public launch?', votes: 2 },
}

async function rig(t: TestContext, upgrade?: (name: string, content: string) => Promise<boolean>) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  Object.defineProperty(globalThis, 'window', { value: {}, configurable: true })
  t.after(() => Reflect.deleteProperty(globalThis, 'window'))
  const { startApp } = await import('../src/app.ts')
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>()
  const states = new Map<string, ServerState>()
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    if (url.pathname === '/api/events') {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          streams.set(url.port, controller)
          init.signal!.addEventListener('abort', () => controller.close(), { once: true })
        },
      }))
    }
    requests.push(url.pathname + url.search)
    const state = states.get(url.port)!
    if (url.pathname === '/api/voice') {
      if (url.searchParams.get('id') !== state.head?.id) {
        return Response.json({ error: 'the next question changed' }, { status: 409 })
      }
      return Response.json({ text: 'Audited twice', state })
    }
    if (url.pathname === '/api/answer') return Response.json(state)
    throw new Error(`Unexpected request: ${url.pathname}`)
  })

  const screen = new Map<string, string>()
  let micAvailable = true
  let handleEvent!: (event: EvenHubEvent) => void
  const show = ({ textObject }: { textObject?: { containerName?: string; content?: string }[] }) => {
    screen.clear()
    for (const text of textObject ?? []) screen.set(text.containerName!, text.content!)
  }
  const bridge = {
    async createStartUpPageContainer(page) { show(page); return 0 },
    async rebuildPageContainer(page) { show(page); return true },
    async textContainerUpgrade({ containerName, content }) {
      if (upgrade && !(await upgrade(containerName!, content!))) return false
      screen.set(containerName!, content!)
      return true
    },
    async audioControl(on) { return !on || micAvailable },
    onEvenHubEvent(fn) { handleEvent = fn; return () => {} },
  } satisfies Pick<EvenAppBridge, 'createStartUpPageContainer' | 'rebuildPageContainer' | 'textContainerUpgrade' | 'audioControl' | 'onEvenHubEvent'>

  const app = startApp(bridge as EvenAppBridge, { server: 'http://localhost:8788', pair: '123456' }, { set() {}, status() {} })
  t.after(() => app.dispose())
  const publish = async (state: ServerState, port = '8788') => {
    states.set(port, state)
    streams.get(port)!.enqueue(new TextEncoder().encode(`event: state\ndata: ${JSON.stringify(state)}\n\n`))
    await nextTurn()
  }
  await publish(first)
  assert.equal(screen.get('question'), first.head?.text)
  return {
    app, publish, requests, screen,
    setMicAvailable(value: boolean) { micAvailable = value },
    gesture(eventType: OsEventTypeList) { handleEvent({ sysEvent: new Sys_ItemEvent({ eventType }) }) },
    audio(bytes: number) { handleEvent({ audioEvent: new AudioEvent({ audioPcm: new Uint8Array(bytes) }) }) },
  }
}

test('a displayed question can be answered while its hint is still updating', { timeout: 2000 }, async (t) => {
  const finishHeader = Promise.withResolvers<void>()
  const finishHint = Promise.withResolvers<void>()
  t.after(() => { finishHeader.resolve(); finishHint.resolve() })
  const r = await rig(t, async (name, content) => {
    if (name === 'head' && content.includes('3 votes')) await finishHeader.promise
    if (name === 'hint' && content === 'Mic unavailable') await finishHint.promise
    return true
  })

  await r.publish({ ...first, head: { ...first.head!, votes: 3 } })
  r.setMicAvailable(false)
  r.gesture(OsEventTypeList.LONG_PRESS_EVENT)
  await nextTurn()
  await r.publish(second)
  finishHeader.resolve()
  await nextTurn()
  assert.equal(r.screen.get('question'), second.head?.text)
  assert.notEqual(r.screen.get('hint'), 'Mic unavailable')

  r.setMicAvailable(true)
  r.gesture(OsEventTypeList.LONG_PRESS_EVENT)
  r.audio(4000)
  r.gesture(OsEventTypeList.LONG_PRESS_RELEASE_EVENT)
  await nextTurn()
  assert.deepEqual(r.requests, ['/api/voice?id=q2'])
})

test('the vote header recovers when the question changes back after a refused text update', { timeout: 2000 }, async (t) => {
  const r = await rig(t, async (name, content) => name !== 'question' || content !== second.head?.text)
  await r.publish(second)
  assert.equal(r.screen.get('question'), first.head?.text)
  assert.match(r.screen.get('head')!, /2 votes/)
  await r.publish({ ...first, version: 3 })
  assert.match(r.screen.get('head')!, /1 vote ·/)
})

test('releasing a hold cancelled by a settings change cannot mark a question answered', { timeout: 2000 }, async (t) => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const r = await rig(t)
  r.gesture(OsEventTypeList.LONG_PRESS_EVENT)
  r.audio(100)
  await nextTurn()
  assert.equal(r.screen.get('hint'), 'Listening... release to send')

  r.app.updateSettings({ server: 'http://localhost:8789', pair: '654321' })
  await r.publish(second, '8789')
  now += 1500
  r.gesture(OsEventTypeList.LONG_PRESS_RELEASE_EVENT)
  r.gesture(OsEventTypeList.CLICK_EVENT)
  await nextTurn()
  assert.deepEqual(
    { requests: r.requests, listening: r.screen.get('hint') === 'Listening... release to send' },
    { requests: [], listening: false },
  )

  now += 801
  r.gesture(OsEventTypeList.CLICK_EVENT)
  await nextTurn()
  assert.deepEqual(r.requests, ['/api/answer'])
})

test('saving the same connection preserves an ongoing voice answer', { timeout: 2000 }, async (t) => {
  const r = await rig(t)
  r.gesture(OsEventTypeList.LONG_PRESS_EVENT)
  r.audio(4000)
  await nextTurn()
  r.app.updateSettings({ server: 'http://localhost:8788', pair: '123456' })
  await r.publish(first)

  r.gesture(OsEventTypeList.LONG_PRESS_RELEASE_EVENT)
  await nextTurn()
  assert.deepEqual(r.requests, ['/api/voice?id=q1'])
})

test('saving the connection cannot answer a question still waiting to be drawn', { timeout: 2000 }, async (t) => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const draw = Promise.withResolvers<boolean>()
  t.after(() => draw.resolve(true))
  const r = await rig(t, async (name, content) =>
    name === 'head' && content.includes('3 votes') ? draw.promise : true)

  await r.publish({ ...first, head: { ...first.head!, votes: 3 } })
  r.app.updateSettings({ server: 'http://localhost:8788', pair: '123456' })
  await r.publish(second)
  assert.equal(r.screen.get('question'), first.head?.text)
  r.gesture(OsEventTypeList.CLICK_EVENT)
  await nextTurn()
  assert.deepEqual(r.requests, [])

  draw.resolve(true)
  await nextTurn()
  assert.equal(r.screen.get('question'), second.head?.text)
  now += 100
  r.gesture(OsEventTypeList.CLICK_EVENT)
  await nextTurn()
  assert.deepEqual(r.requests, ['/api/answer'])
})

test('a delayed voice reply cannot show an answer already undone during reconnect', { timeout: 2000 }, async (t) => {
  const r = await rig(t)
  const { Api } = await import('../src/api.ts')
  const reply = Promise.withResolvers<{ text: string; state: ServerState }>()
  const voice = t.mock.method(Api.prototype, 'voice', () => reply.promise)

  r.gesture(OsEventTypeList.LONG_PRESS_EVENT)
  r.audio(4000)
  r.gesture(OsEventTypeList.LONG_PRESS_RELEASE_EVENT)
  await nextTurn()
  assert.equal(voice.mock.callCount(), 1)
  const answered: ServerState = {
    ...second,
    now: 1000,
    mode: 'answered',
    answered: { id: 'q1', text: first.head!.text, takeaway: 'Audited twice', msLeft: 4000, expiresAt: 5000 },
  }
  await r.publish(answered)
  await r.publish({ ...first, now: 1500, version: 3 })
  r.app.updateSettings({ server: 'http://localhost:8788', pair: '123456' })

  reply.resolve({ text: 'Audited twice', state: answered })
  await nextTurn()
  assert.ok([...r.screen.values()].every(text => !text.includes('Audited twice')))
})
