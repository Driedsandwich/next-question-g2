import assert from 'node:assert/strict'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { test } from 'node:test'
import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { DEFAULT_SERVER, loadSettings, mountSettings, saveSettings } from '../src/settings.ts'

test('a refused settings write reports failure and keeps the previous connection', async (t) => {
  Object.defineProperty(globalThis, 'location', { value: { search: '' }, configurable: true })
  t.after(() => Reflect.deleteProperty(globalThis, 'location'))
  const previous = { server: 'http://localhost:8788', pair: '123456' }
  const updated = { server: 'http://localhost:9788', pair: '654321' }
  const storage = new Map([['nextquestion.server', previous.server], ['nextquestion.pair', previous.pair]])
  let refuse = true
  let waitForWrite: Promise<void> | undefined
  const writes: string[] = []
  const bridge = {
    getLocalStorage: async (key) => storage.get(key) ?? '',
    setLocalStorage: async (key, value) => {
      writes.push(value)
      await waitForWrite
      if (refuse && value.includes(updated.pair)) return false
      storage.set(key, value)
      return true
    },
  } satisfies Pick<EvenAppBridge, 'getLocalStorage' | 'setLocalStorage'>

  class Element extends EventTarget {
    value = ''
    textContent = ''
    className = ''
    disabled = false
  }
  const controls = new Map(['server', 'pair', 'minutes', 'start', 'end', 'status', 'save'].map((id) => [`#${id}`, new Element()]))
  const root = { innerHTML: '', querySelector: (selector: string) => controls.get(selector) } as unknown as HTMLElement
  const ui = mountSettings(root, await loadSettings(bridge as EvenAppBridge), {
    save: (settings) => saveSettings(bridge as EvenAppBridge, settings),
    async session() {},
  })
  assert.equal(controls.get('#server')!.value, previous.server)
  assert.equal(controls.get('#pair')!.value, previous.pair)

  ui.set(updated)
  controls.get('#save')!.dispatchEvent(new Event('click'))
  await nextTurn()
  assert.match(controls.get('#status')!.textContent, /^Could not save:/)
  assert.equal(controls.get('#status')!.className, 'err')
  assert.deepEqual(await loadSettings(bridge as EvenAppBridge), previous)

  refuse = false
  const slowWrite = Promise.withResolvers<void>()
  waitForWrite = slowWrite.promise
  controls.get('#save')!.dispatchEvent(new Event('click'))
  assert.equal(controls.get('#save')!.disabled, true)
  ui.set({ server: updated.server, pair: '123123' })
  controls.get('#save')!.dispatchEvent(new Event('click'))
  assert.equal(writes.length, 2)
  slowWrite.resolve()
  await nextTurn()
  assert.equal(controls.get('#save')!.disabled, false)
  assert.equal(controls.get('#status')!.textContent, 'Saved. Connecting...')
  assert.deepEqual(await loadSettings(bridge as EvenAppBridge), updated)
})

test('an empty field in a saved connection never takes a value from the old connection', async (t) => {
  Object.defineProperty(globalThis, 'location', { value: { search: '' }, configurable: true })
  t.after(() => Reflect.deleteProperty(globalThis, 'location'))
  const storage = new Map([['nextquestion.server', 'http://localhost:9788'], ['nextquestion.pair', '123456']])
  const bridge = {
    async getLocalStorage(key) { return storage.get(key) ?? '' },
    async setLocalStorage(key, value) { storage.set(key, value); return true },
  } satisfies Pick<EvenAppBridge, 'getLocalStorage' | 'setLocalStorage'>
  const saved = { server: 'http://localhost:8788', pair: '' }
  await saveSettings(bridge as EvenAppBridge, saved)
  assert.deepEqual(await loadSettings(bridge as EvenAppBridge), saved)
  await saveSettings(bridge as EvenAppBridge, { server: '', pair: '654321' })
  assert.deepEqual(await loadSettings(bridge as EvenAppBridge), { server: DEFAULT_SERVER, pair: '654321' })
})
