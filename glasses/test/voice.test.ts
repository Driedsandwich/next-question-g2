import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { AudioEvent, OsEventTypeList, Sys_ItemEvent, type EvenAppBridge, type EvenHubEvent } from '@evenrealities/even_hub_sdk'
import type { ServerState } from '../src/api.ts'

const cases = [
  ['keeps the question shown when the hold began', 'during-hold'],
  ['uses the displayed question while the next question is still rendering', 'during-render'],
  ['uses the displayed question after a refused question upgrade', 'render-refused'],
  ['does not send the recording after the settings change', 'settings-change'],
] as const

for (const [name, scenario] of cases) test(name, { timeout: 2000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  Object.defineProperty(globalThis, 'window', { value: {}, configurable: true })
  t.after(() => Reflect.deleteProperty(globalThis, 'window'))
  const { startApp } = await import('../src/app.ts')

  const events = new TransformStream<Uint8Array>()
  const writer = events.writable.getWriter()
  const voice = Promise.withResolvers<URL>()
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/api/events') return new Response(url.port === '8788' ? events.readable : new ReadableStream())
    if (url.pathname === '/api/voice') {
      voice.resolve(url)
      return Response.json({ error: 'the next question changed' }, { status: 409 })
    }
    throw new Error(`Unexpected request: ${url.pathname}`)
  })

  const firstQuestion = Promise.withResolvers<void>()
  const changedQuestion = Promise.withResolvers<void>()
  const renderNext = Promise.withResolvers<void>()
  const stoppedMic = Promise.withResolvers<void>()
  let handleEvent!: (event: EvenHubEvent) => void
  const bridge = {
    createStartUpPageContainer: async () => 0,
    rebuildPageContainer: async () => {
      firstQuestion.resolve()
      return true
    },
    textContainerUpgrade: async ({ containerName }) => {
      if (containerName === 'question') {
        changedQuestion.resolve()
        if (scenario === 'during-render') await renderNext.promise
        if (scenario === 'render-refused') return false
      }
      return true
    },
    audioControl: async (on) => {
      if (!on && scenario === 'settings-change') await stoppedMic.promise
      return true
    },
    onEvenHubEvent(fn) {
      handleEvent = fn
      return () => {}
    },
  } satisfies Pick<EvenAppBridge, 'createStartUpPageContainer' | 'rebuildPageContainer' | 'textContainerUpgrade' | 'audioControl' | 'onEvenHubEvent'>

  const state: ServerState = {
    version: 1, now: 0, mode: 'question',
    session: { status: 'live', minutes: 30, minutesLeft: 30, startedAt: 0, endsAt: 1800000 },
    head: { id: 'q1', text: 'Who funds the foundation?', votes: 1 },
    position: 1, total: 2, counts: { open: 2, answered: 0, collected: 2 },
    answered: null, ended: null,
  }
  const publish = (s: ServerState) => writer.write(new TextEncoder().encode(`event: state\ndata: ${JSON.stringify(s)}\n\n`))
  const app = startApp(bridge as EvenAppBridge, { server: 'http://localhost:8788', pair: '123456' }, { set() {}, status() {} })
  try {
    await publish(state)
    await firstQuestion.promise
    await setImmediate()
    const next = { ...state, version: 2, head: { id: 'q2', text: 'When is the public launch?', votes: 2 } }
    if (scenario === 'during-render' || scenario === 'render-refused') {
      await publish(next)
      await changedQuestion.promise
    }
    handleEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_EVENT }) })
    handleEvent({ audioEvent: new AudioEvent({ audioPcm: new Uint8Array(4000) }) })

    if (scenario === 'during-hold') {
      await publish(next)
      await changedQuestion.promise
    }
    handleEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT }) })
    renderNext.resolve()

    if (scenario === 'settings-change') {
      app.updateSettings({ server: 'http://localhost:8789', pair: '654321' })
      stoppedMic.resolve()
      let sent = false
      void voice.promise.then(() => { sent = true })
      await setImmediate()
      assert.equal(sent, false)
    } else {
      assert.equal((await voice.promise).searchParams.get('id'), 'q1')
    }
  } finally {
    app.dispose()
    await writer.close()
  }
})
