import type { FalloutOutcomes, Outcomes, OutcomeSums, Unions } from '../studies/readouts.ts'
import type { Study } from '../studies/study.ts'

export type Side = 'attacker' | 'defender'
export const SIDES = ['attacker', 'defender'] as const

export interface StudySums {
  /** Detonations counted so far, of either side. */
  all: number
  attacker: OutcomeSums
  defender: OutcomeSums
}

/** What each side's detonations add up to, target by target. */
export function sumsOf(study: Study, outcomes: Outcomes, falloutOutcomes: FalloutOutcomes): StudySums {
  const sideOf: Record<string, Side> = {}
  const totals = { attacker: 0, defender: 0 }
  for (const e of study.entities) {
    if (e.kind !== 'effect') continue
    const side = e.side ?? 'attacker'
    sideOf[e.id] = side
    totals[side] += 1
  }
  const forSide = (side: Side): OutcomeSums => {
    const values = Object.entries(outcomes)
      .filter(([id]) => sideOf[id] === side)
      .map(([, o]) => o)
    const fallout = Object.entries(falloutOutcomes)
      .filter(([id]) => sideOf[id] === side)
      .map(([, o]) => o)
    return {
      computed: values.length,
      total: totals[side],
      blastDead: values.reduce((s, o) => s + o.blast.fatal, 0),
      blastInjured: values.reduce((s, o) => s + o.blast.injured, 0),
      fireDead: values.reduce((s, o) => s + o.fire.fatal, 0),
      falloutComputed: fallout.length,
      falloutDead: fallout.reduce((s, o) => s + o.dead, 0),
      under1: fallout.reduce((s, o) => s + o.under1, 0),
      falloutHours: fallout.length > 0 ? Math.max(...fallout.map((o) => o.hours)) : 0,
    }
  }
  return { all: Object.keys(outcomes).length, attacker: forSide('attacker'), defender: forSide('defender') }
}

export interface SideResult {
  name: string
  detonations: number
  /** Dead by the union in sequence where the grid was summed, else the per-target sum with fire; null when nothing was computed. */
  dead: number | null
  injured: number | null
  method: 'union' | 'summed' | 'none'
}

export interface StudyResult {
  attacker: SideResult
  defender: SideResult
}

/** True when every detonation of both sides is in its union. */
export function allCounted(sums: StudySums, unions: Unions): boolean {
  return SIDES.every((side) => sums[side].total === 0 || (unions[side]?.detonations ?? 0) >= sums[side].total)
}

/** The number a study ends on, for each side, by the best method that finished. */
export function resultOf(study: Study, sums: StudySums, unions: Unions): StudyResult {
  const forSide = (side: Side): SideResult => {
    const s = sums[side]
    const u = unions[side]
    const name = side === 'attacker' ? (study.sides?.attacker.name ?? 'Attacker') : (study.sides?.defender.name ?? 'Defender')
    if (u && u.detonations >= s.total && s.total > 0) return { name, detonations: s.total, dead: u.totals.underPlume > 0 ? u.totals.combinedDead : u.totals.fireDead, injured: u.totals.blastInjured, method: 'union' }
    if (s.computed > 0) return { name, detonations: s.total, dead: s.fireDead, injured: s.blastInjured, method: 'summed' }
    return { name, detonations: s.total, dead: null, injured: null, method: 'none' }
  }
  return { attacker: forSide('attacker'), defender: forSide('defender') }
}
