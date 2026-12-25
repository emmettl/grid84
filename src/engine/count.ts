import { applyBands, bandPopulations, OTA_BANDS, outcome, radiusForPsi, type Burst } from '../models/casualties.ts'
import { thirdDegreeBurnRadiusMetres } from '../models/blast.ts'
import type { ExposureService } from '../models/exposure-service.ts'
import type { UnionDetonation } from '../models/exposure.ts'
import { acuteMortality, plume } from '../models/fallout.ts'
import { STAY_HOURS, type FalloutOutcomes, type Outcomes, type Unions } from '../studies/readouts.ts'
import type { EffectEntity, Study } from '../studies/study.ts'
import { modeOf } from './features.ts'
import { SIDES, type Side } from './sums.ts'

/**
 * Hours after a burst at which the fallout count is brought up to date. The
 * dose accumulates from arrival, so the figure grows through the study
 * instead of arriving whole at the end; these are the steps it is recomputed
 * at, since each one costs a pass over the grid.
 */
const FALLOUT_STAGES = [1, 2, 4, 8, 16, 24, 36, 48, 72, 96]
/** The OTA bands' fatal and injured fractions, for the union. */
const BAND_FRACTIONS = OTA_BANDS.map((b) => ({ fatal: b.fatal, injured: b.injured }))
/** How long the clock must have stopped going back before the count is taken again, milliseconds. */
const SETTLE_MS = 300
/** A running study adds to its unions at most this often, milliseconds. */
const UNION_EVERY_MS = 1_500

/** The part of the exposure service a count asks. */
export type Population = Pick<ExposureService, 'grid' | 'exposure' | 'polygons' | 'union' | 'unionPlumes' | 'unionReset' | 'destroy'>

export interface Tally {
  outcomes: Outcomes
  falloutOutcomes: FalloutOutcomes
  unions: Unions
}

/**
 * The dead of a study up to a time. Each detonation is counted once when the
 * clock passes it, by itself and in its side's union; the answers come back
 * from the workers when they are ready and raise `onChange`. A clock that goes
 * back behind something already counted throws the count away and takes it
 * again, because the union can only be added to.
 */
export class Count {
  private population: Population | null = null
  private outcomes: Outcomes = {}
  private falloutOutcomes: FalloutOutcomes = {}
  private unions: Unions = {}
  private readonly computed = new Set<string>()
  /** The stage each plume's count has been carried to, hours after its burst. */
  private readonly falloutStage = new Map<string, number>()
  /** Detonations due but not yet added to their side's union. */
  private queue: Record<Side, UnionDetonation[]> = { attacker: [], defender: [] }
  private busy: Record<Side, boolean> = { attacker: false, defender: false }
  private united: Record<Side, number> = { attacker: 0, defender: 0 }
  private plumes: Record<Side, number> = { attacker: 0, defender: 0 }
  private lastUnion = Number.NEGATIVE_INFINITY
  /** The latest study time anything has been counted up to; the clock behind it means the count is of things that have not happened. */
  private countedTo = Number.NEGATIVE_INFINITY
  private countAfter = Number.NEGATIVE_INFINITY
  /** Raised when the count is thrown away, so an answer still on its way from the worker is not added to the next one. */
  private epoch = 0

  constructor(private readonly study: Study, private readonly onChange: () => void) {}

  /** The people to count among; null stops the counting. */
  use(population: Population | null): void {
    this.population = population
    this.clear()
  }

  tally(): Tally {
    return { outcomes: { ...this.outcomes }, falloutOutcomes: { ...this.falloutOutcomes }, unions: { ...this.unions } }
  }

  clear(): void {
    this.epoch += 1
    this.countedTo = Number.NEGATIVE_INFINITY
    this.computed.clear()
    this.falloutStage.clear()
    this.outcomes = {}
    this.falloutOutcomes = {}
    this.unions = {}
    this.queue = { attacker: [], defender: [] }
    this.busy = { attacker: false, defender: false }
    this.united = { attacker: 0, defender: 0 }
    this.plumes = { attacker: 0, defender: 0 }
    for (const side of SIDES) this.population?.unionReset(side).catch(() => undefined)
    this.onChange()
  }

  /**
   * Hold the count to the clock. The dead of a detonation that has not
   * happened yet are not shown. Returns whether it may be added to: not while
   * the clock is still being dragged back.
   */
  follow(time: number, now: number): boolean {
    if (time < this.countedTo - 0.5) {
      this.clear()
      this.countAfter = now + SETTLE_MS
    }
    return now >= this.countAfter
  }

  /** Count everything due by `time` that has not been. `end` is where the study stops. */
  add(time: number, burst: Burst, end: number): void {
    if (!this.population?.grid) return
    for (const e of this.study.entities) {
      if (e.kind !== 'effect' || time < e.time) continue
      if (!this.computed.has(e.id)) this.addDetonation(e, burst)
      if (burst === 'surface' && e.fallout) this.addFallout(e, time, end)
    }
  }

  private addDetonation(e: EffectEntity, burst: Burst): void {
    const population = this.population!
    const epoch = this.epoch
    this.computed.add(e.id)
    this.countedTo = Math.max(this.countedTo, e.time)
    const yieldKt = e.effects.yieldKt
    const mode = modeOf(e, burst)
    const fireRadius = thirdDegreeBurnRadiusMetres(yieldKt)
    const bands = OTA_BANDS.map((b) => ({ key: b.key, radius: radiusForPsi(yieldKt, b.minPsi, mode) }))
    const grid = this.gridName(population)
    this.queue[e.side ?? 'attacker'].push({ center: e.center, bandRadii: bands.map((b) => b.radius), fireRadius })
    population
      .exposure({ center: e.center, rings: [...bands, { key: 'fire', radius: fireRadius }], subsamples: 4 })
      .then((result) => {
        if (epoch !== this.epoch) return
        this.outcomes[e.id] = { ...outcome(applyBands(bandPopulations(result.within)), result.within.fire ?? 0), grid }
        this.onChange()
      })
      .catch((error: unknown) => {
        if (epoch !== this.epoch) return
        console.warn('exposure failed', error)
        this.computed.delete(e.id)
      })
  }

  /**
   * The fallout count is carried forward as the dose accumulates: the plume
   * reaches further and the people under the near contours have taken more, so
   * the figure grows through the study rather than arriving whole. Stages while
   * the study runs; at its end the count is carried out to a month, which the
   * readout labels.
   */
  private addFallout(e: EffectEntity, time: number, end: number): void {
    const population = this.population!
    const f = e.fallout!
    const atEnd = time >= end - 1
    const hours = atEnd ? STAY_HOURS : FALLOUT_STAGES.filter((h) => h <= Math.min((time - e.time) / 3_600, f.untilHours)).pop()
    if (hours === undefined || hours <= (this.falloutStage.get(e.id) ?? 0)) return
    const epoch = this.epoch
    const side = e.side ?? 'attacker'
    // The union keeps the worst dose each person has taken, so re-adding a plume at a later hour raises it rather than counting it twice.
    if (!this.falloutStage.has(e.id)) this.plumes[side] += 1
    this.falloutStage.set(e.id, hours)
    this.countedTo = Math.max(this.countedTo, atEnd ? end : e.time + hours * 3_600)
    const contours = plume({ center: e.center, yieldKt: e.effects.yieldKt, fissionFraction: f.fissionFraction, windMph: f.windMph, downwindBearingDeg: f.downwindBearingDeg, untilHours: hours, shearDeg: f.shearDeg, terrainFactor: f.terrainFactor, reachedHours: hours })
    const grid = this.gridName(population)
    population
      .unionPlumes(side, e.id, contours.map((c) => ({ ring: c.ring, doseMidRads: c.doseMidRads })), BAND_FRACTIONS)
      .then((totals) => {
        if (epoch !== this.epoch) return
        this.unions[side] = { totals, detonations: this.united[side], plumes: this.plumes[side] }
        this.onChange()
      })
      .catch((error: unknown) => {
        if (epoch === this.epoch) console.warn('plume union failed', error)
      })
    population
      .polygons(contours.map((c) => ({ key: c.key, ring: c.ring })))
      .then((r) => {
        if (epoch !== this.epoch) return
        let dead = 0
        for (let i = 0; i < contours.length; i += 1) {
          const inner = i > 0 ? (r.within[contours[i - 1].key] ?? 0) : 0
          const band = Math.max(0, (r.within[contours[i].key] ?? 0) - inner)
          dead += band * acuteMortality(contours[i].doseMidRads)
        }
        this.falloutOutcomes[e.id] = { under1: r.within[contours[contours.length - 1].key] ?? 0, dead, grid, hours }
        this.onChange()
      })
      .catch((error: unknown) => {
        if (epoch !== this.epoch) return
        console.warn('fallout exposure failed', error)
        this.falloutStage.delete(e.id)
      })
  }

  /** Each side's union takes the new detonations in batches, so a person under several is counted once. */
  unite(now: number, playing: boolean): void {
    const population = this.population
    if (!population?.grid) return
    for (const side of SIDES) {
      if (!this.queue[side].length || this.busy[side] || (now - this.lastUnion < UNION_EVERY_MS && playing)) continue
      this.lastUnion = now
      const batch = this.queue[side].splice(0)
      this.busy[side] = true
      this.united[side] += batch.length
      const detonations = this.united[side]
      const epoch = this.epoch
      population
        .union(side, batch, BAND_FRACTIONS)
        .then((totals) => {
          if (epoch !== this.epoch) return
          this.unions[side] = { totals, detonations, plumes: this.plumes[side] }
          this.onChange()
        })
        .catch((error: unknown) => {
          if (epoch === this.epoch) console.warn('union failed', error)
        })
        .finally(() => {
          if (epoch === this.epoch) this.busy[side] = false
        })
    }
  }

  private gridName(population: Population): string {
    return `${population.grid!.source.name} · ${population.grid!.source.year}`
  }
}
