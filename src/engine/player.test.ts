import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UnionTotals } from '../models/exposure.ts'
import { promptEffects } from '../models/blast.ts'
import type { EffectEntity, Study } from '../studies/study.ts'
import { StudyPlayer, type Picture, type PlayerOptions, type Stage, type StageEvents } from './player.ts'
import { allCounted, resultOf, sumsOf } from './sums.ts'

const effect = (id: string, time: number, side: 'attacker' | 'defender' = 'attacker'): EffectEntity => ({
  kind: 'effect', id, name: id, designation: id, evidence: 'modelled', provenance: [], side, center: [10, 50], time, effects: promptEffects(100), facts: [],
} as unknown as EffectEntity)

const study: Study = {
  id: 'test', title: 'Test', subtitle: '', bounds: { start: 0, end: 1_000 }, startTime: 0, view: { center: [0, 0], zoom: 1 },
  entities: [effect('a', 100), effect('b', 110), effect('c', 500, 'defender')],
  events: [{ time: 0, text: 'ORDER' }, { time: 100, text: 'FIRST' }, { time: 500, text: 'REPLY', camera: { center: [1, 2], zoom: 3 } }],
  omissions: [], populationGrid: 'specimen',
}

/** A stage with no map: it keeps what it was told. */
function fakeStage(events: StageEvents) {
  const told = { pictures: [] as Picture[], flashed: [] as string[], crossed: [] as string[], flights: 0, drifts: 0 }
  const stage = {
    renderer: 'none', lost: false,
    frame: () => undefined,
    draw: (picture: Picture) => {
      told.pictures.push(picture)
      for (const e of study.entities) if (e.kind === 'effect' && picture.crossed(e.time)) told.crossed.push(e.id)
    },
    select: () => undefined, setTrails: () => undefined, open: () => undefined, destroy: () => undefined,
    flash: (e: EffectEntity) => told.flashed.push(e.id),
    fly: () => { told.flights += 1 },
    flyToStep: () => { told.flights += 1 },
    drift: () => { told.drifts += 1 },
  } satisfies Stage & { lost: boolean }
  return { stage: stage as Stage & { lost: boolean }, told, events }
}

/** Every detonation finds a thousand people inside every ring; a union remembers how many it was given. */
function fakePopulation() {
  const united: Record<string, number> = {}
  const totals = (n: number): UnionTotals => ({ blastDead: n, blastInjured: n, fireDead: n, falloutDead: 0, combinedDead: n, underPlume: 0, personRads: 0, samples: n })
  return {
    grid: { source: { name: 'SPECIMEN', year: 2000, licence: 'none' }, total: 1, cellSize: 1 },
    load: () => Promise.resolve(),
    exposure: (r: { rings: Array<{ key: string }> }) => Promise.resolve({ within: Object.fromEntries(r.rings.map((x) => [x.key, 1_000])) }),
    polygons: () => Promise.resolve({ within: {}, cellsVisited: 0 }),
    union: (key: string, batch: unknown[]) => Promise.resolve(totals((united[key] = (united[key] ?? 0) + batch.length))),
    unionPlumes: (key: string) => Promise.resolve(totals(united[key] ?? 0)),
    unionReset: (key: string) => { united[key] = 0; return Promise.resolve() },
    destroy: () => undefined,
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

async function mounted(options: PlayerOptions = {}) {
  const player = new StudyPlayer(study, { population: () => Promise.resolve(fakePopulation() as never), ...options })
  let fake!: ReturnType<typeof fakeStage>
  const unmount = player.mount((events) => (fake = fakeStage(events)).stage)
  fake.events.onReady()
  await settle()
  let now = performance.now()
  /** Frames 16 ms apart, letting the workers answer between them. */
  const run = async (frames: number) => {
    for (let i = 0; i < frames; i += 1) {
      now += 16
      player.frame(now)
      await Promise.resolve()
    }
    await settle()
  }
  return { player, unmount, run, ...fake }
}

const counted = (player: StudyPlayer) => Object.keys(player.snapshot().outcomes).sort()

describe('StudyPlayer', () => {
  beforeEach(() => {
    // The test turns the frames itself.
    vi.stubGlobal('requestAnimationFrame', () => 0)
    vi.stubGlobal('cancelAnimationFrame', () => undefined)
    vi.stubGlobal('window', globalThis)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('runs a study to its end and counts everybody once', async () => {
    const { player, run } = await mounted({ rate: 600, playing: true })
    await run(400)
    const s = player.snapshot()
    expect(s.clock).toMatchObject({ time: 1_000, playing: false })
    expect(counted(player)).toEqual(['a', 'b', 'c'])
    const sums = sumsOf(study, s.outcomes, s.falloutOutcomes)
    expect(allCounted(sums, s.unions)).toBe(true)
    expect(resultOf(study, sums, s.unions)).toMatchObject({ attacker: { detonations: 2, dead: 2, method: 'union' }, defender: { detonations: 1, dead: 1 } })
  })

  it('shows every detonation the running clock passes, including between two pictures', async () => {
    const { told, run } = await mounted({ rate: 60, playing: true })
    await run(1_100)
    expect(told.crossed).toEqual(['a', 'b', 'c'])
  })

  it('does not show one the clock was only moved across', async () => {
    const { player, told, run } = await mounted()
    player.scrub(600)
    await run(10)
    expect(told.crossed).toEqual([])
    expect(counted(player)).toEqual(['a', 'b', 'c'])
  })

  it('takes the dead back when the clock goes back', async () => {
    const { player, run } = await mounted()
    player.scrub(1_000)
    await run(40)
    expect(counted(player)).toEqual(['a', 'b', 'c'])
    player.scrub(105)
    await run(40)
    expect(counted(player)).toEqual(['a'])
    expect(player.snapshot().unions.attacker?.detonations).toBe(1)
    expect(player.snapshot().unions.defender).toBeUndefined()
  })

  it('counts a clock already stopped when the people arrive', async () => {
    let arrive!: (p: never) => void
    const { player, run } = await mounted({ population: () => new Promise((resolve) => { arrive = resolve }) })
    player.scrub(1_000)
    await run(10)
    expect(counted(player)).toEqual([])
    arrive(fakePopulation() as never)
    await settle()
    await run(20)
    expect(counted(player)).toEqual(['a', 'b', 'c'])
  })

  it('steps to an event with its camera and its flash', async () => {
    const { player, told } = await mounted()
    player.step(1)
    expect(player.snapshot().clock.time).toBe(100)
    expect(told).toMatchObject({ flashed: ['a'], flights: 1 })
  })

  it('holds the clock while the graphics are lost', async () => {
    const { player, stage, run } = await mounted({ rate: 60, playing: true })
    await run(20)
    stage.lost = true
    const { time } = player.snapshot().clock
    await run(20)
    expect(player.snapshot().clock.time).toBe(time)
    stage.lost = false
    await run(20)
    expect(player.snapshot().clock.time).toBeGreaterThan(time)
  })

  it('in orbit drifts, and flies only for a camera the study wrote', async () => {
    const { told, run } = await mounted({ rate: 600, playing: true, orbit: true })
    await run(200)
    expect(told.flights).toBe(1)
    expect(told.drifts).toBe(200)
  })

  it('tells an interface only when something has changed, and stops when taken down', async () => {
    const { player, unmount, run } = await mounted()
    await run(10)
    const before = player.snapshot()
    const told = vi.fn()
    player.subscribe(told)
    await run(30)
    expect(told).not.toHaveBeenCalled()
    expect(player.snapshot()).toBe(before)
    unmount()
    player.setPlaying(true)
    await run(10)
    expect(player.snapshot().clock.time).toBe(0)
  })
})
