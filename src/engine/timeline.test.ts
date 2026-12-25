import { describe, expect, it } from 'vitest'
import type { EffectEntity, Study, StudyEvent } from '../studies/study.ts'
import { ableArcher } from '../studies/able-archer/war-scare.ts'
import { ALERT_FORCE } from '../studies/siop62/alert-force.ts'
import { seventyTwoMinutes } from '../studies/minutes72/scenario.ts'
import { frameOf, positionOf, stepAt, stepFrom, timeAt, timelineOf, zoomForFrame } from './timeline.ts'

const effect = (id: string, time: number, center: [number, number], side?: 'attacker' | 'defender'): EffectEntity =>
  ({ kind: 'effect', id, name: id, designation: '', time, center, side, effects: { yieldKt: 100, rings: [{ key: 'psi1', radius: 10_000 }] }, facts: [], evidence: 'modelled', provenance: { source: 'test' } }) as unknown as EffectEntity

const study = (events: StudyEvent[], entities: EffectEntity[] = []): Study => ({ id: 't', title: '', subtitle: '', bounds: { start: -120, end: 172_800 }, view: { center: [0, 0], zoom: 3 }, entities, events, omissions: [] })

const strike = study(
  [
    { time: -120, text: 'ORDER' },
    { time: 0, text: 'LAUNCH', camera: { center: [20, 50], zoom: 5 } },
    { time: 1, text: 'BOOST' },
    { time: 826, text: 'ONE MINUTE', camera: { center: [8.5, 47.4], zoom: 13, fit: [[8, 47], [9, 48]] } },
    { time: 886, text: 'DETONATION' },
    { time: 887, text: 'LAST DOWN' },
    { time: 4_486, text: 'FALLOUT' },
  ],
  [effect('a', 886, [8.54, 47.37]), effect('b', 887, [8.6, 47.4])],
)
const steps = timelineOf(strike, strike.bounds, -120)

describe('timelineOf', () => {
  it('makes one step of events a second or two apart, standing at the last of them', () => {
    expect(steps.map((s) => s.text)).toEqual(['ORDER', 'LAUNCH', 'ONE MINUTE', 'DETONATION', 'FALLOUT', 'END OF THE RUN'])
    expect(steps[1].time).toBe(1)
    expect(steps[3].time).toBe(887)
    expect(steps.map((s) => s.detonation)).toEqual([false, false, false, true, false, false])
  })

  it('keeps the camera already on the target, and carries it to steps with none', () => {
    expect(steps[0].camera.kind).toBe('opening')
    expect(steps.slice(2).map((s) => s.cameraFrom)).toEqual([2, 2, 2, 2])
  })

  it('leaves out events outside the bounds, and adds where the clock opens', () => {
    const s = timelineOf(study([{ time: -9_999, text: 'BEFORE' }, { time: 60, text: 'IN' }]), { start: -600, end: 600 }, -300)
    expect(s.map((x) => [x.time, x.text])).toEqual([[-300, 'OPENING'], [60, 'IN'], [600, 'END OF THE RUN']])
  })

  it('frames the side whose weapon goes off, not the other', () => {
    const s = timelineOf(study([{ time: 100, text: 'FIRST' }, { time: 500, text: 'LATER' }], [effect('a', 100, [30, 55]), effect('b', 200, [32, 55]), effect('c', 150, [-100, 40], 'defender'), effect('d', 900, [-90, 40], 'defender')]), { start: 0, end: 1_000 }, 0)
    const first = s[1].camera
    expect(first.kind).toBe('framed')
    if (first.kind === 'framed') expect(first.frame.center[0]).toBeCloseTo(31, 0)
  })
})

describe('the scale', () => {
  it('gives every gap between two steps the same room', () => {
    expect(positionOf(steps, strike.bounds, 887)).toBeCloseTo(3 / 5)
    expect(positionOf(steps, strike.bounds, -120)).toBe(0)
    expect(positionOf(steps, strike.bounds, 172_800)).toBe(1)
  })

  it('goes there and back', () => {
    for (const p of [0, 0.001, 0.2, 0.37, 0.6, 0.999, 1]) expect(positionOf(steps, strike.bounds, timeAt(steps, strike.bounds, p))).toBeCloseTo(p, 6)
    expect(timeAt(steps, strike.bounds, 1)).toBe(172_800)
  })
})

describe('stepping', () => {
  it('goes on to the next and back to the one just passed', () => {
    expect(stepAt(steps, 400)).toBe(1)
    expect(stepFrom(steps, 400, 1)).toBe(2)
    expect(stepFrom(steps, 400, -1)).toBe(1)
    expect(stepFrom(steps, 1, -1)).toBe(0)
    expect(stepFrom(steps, -120, -1)).toBeNull()
    expect(stepFrom(steps, 172_800, 1)).toBeNull()
  })
})

describe('frameOf', () => {
  it('finds the middle across the date line', () => {
    const f = frameOf([[170, 0], [-170, 0]])
    expect(Math.abs(f!.center[0])).toBeCloseTo(180)
    expect(f!.reachDegrees).toBeCloseTo(10)
  })

  it('has none for nothing, or for points all round the Earth', () => {
    expect(frameOf([])).toBeNull()
    expect(frameOf([[0, 0], [180, 0]])).toBeNull()
  })

  it('comes closer for a smaller reach, within limits', () => {
    const at = (reachDegrees: number) => zoomForFrame({ center: [0, 0], reachDegrees }, 400)
    expect(at(1)).toBeGreaterThan(at(10))
    expect(at(0)).toBeLessThanOrEqual(12)
    expect(at(180)).toBeGreaterThanOrEqual(0.6)
  })
})

describe('the studies', () => {
  it.each([
    ['alert force', ALERT_FORCE.study],
    ['able archer', ableArcher()],
    ['the book', seventyTwoMinutes('book')],
    ['the salvo', seventyTwoMinutes('salvo')],
  ])('%s: steps run in order and every detonation event is in shot', (_, s) => {
    const t = timelineOf(s, s.bounds, s.startTime ?? Math.max(s.bounds.start, -600))
    for (let i = 1; i < t.length; i += 1) expect(t[i].time).toBeGreaterThan(t[i - 1].time)
    expect(t.some((x) => x.detonation)).toBe(true)
    for (const x of t) if (x.detonation) expect(x.camera.kind).not.toBe('opening')
  })
})
