import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { Engine } from '../src/engine.ts'
import { rulesMerger } from '../src/merger.ts'
import { TelegramSource } from '../src/sources/telegram.ts'
import { MemLog } from './helpers.ts'

it.each(['before the headers', 'partway through the body'])('unblocks the AMA when Telegram stops %s', async (stall) => {
  let contacted = false
  const server = createServer((_req, res) => {
    contacted = true
    if (stall === 'partway through the body') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"ok":')
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const opts = { apiBase, token: 'test-token', pairCode: '424242', chatId: '-100123', requestTimeoutMs: 200 }
  const source = new TelegramSource(opts)
  const engine = new Engine({ source: 'telegram', merger: rulesMerger, transcriber: null, log: new MemLog(), announcer: source })
  const starting = engine.startSession(30)
  const asking = engine.ask('Who funds the foundation?', 'reader')

  try {
    const outcome = await Promise.race([
      Promise.all([starting, asking]).then(() => 'question queued'),
      delay(1200, 'still waiting', { ref: false }),
    ])
    expect(contacted).toBe(true)
    expect(outcome).toBe('question queued')
    expect(engine.getState().head?.text).toBe('Who funds the foundation?')
    expect(error).toHaveBeenCalledWith(expect.stringContaining('sendMessage failed (0): request timed out'))
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await Promise.allSettled([starting, asking])
    error.mockRestore()
  }
})
