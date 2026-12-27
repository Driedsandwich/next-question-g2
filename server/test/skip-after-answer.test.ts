import { expect, it } from 'vitest'
import { ANSWER_WINDOW_MS } from '../src/engine.ts'
import { liveRig } from './helpers.ts'

it.each([
  { timing: 'before the upkeep tick', tick: false },
  { timing: 'after the upkeep tick', tick: true },
])('undoes the skip of a still-open question $timing once another answer is final', async ({ tick }) => {
  const { engine, clock, log, say } = await liveRig()
  const skipped = await engine.ask('Who funds the foundation?', 'u1')
  const answered = await engine.ask('When is the mainnet launch?', 'u2')
  const next = await engine.ask('Will the docs be translated?', 'u3')
  engine.skip({ id: skipped.id })
  await engine.answer({ id: answered.id })

  clock.advance(ANSWER_WINDOW_MS)
  if (tick) await engine.tick()
  expect(engine.getState().head?.id).toBe(next.id)

  expect(engine.back()).toMatchObject({ head: { id: skipped.id }, counts: { open: 2, answered: 1 } })
  expect(engine.questions().map(({ id, skipped }) => ({ id, skipped }))).toEqual([
    { id: skipped.id, skipped: false },
    { id: next.id, skipped: false },
  ])
  await engine.tick()
  expect(log.rows.map((row) => row.id)).toEqual([answered.id])
  expect(say.lines).toEqual(['✅ Answered: When is the mainnet launch?'])
})
