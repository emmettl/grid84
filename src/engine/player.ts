import type { Burst } from '../models/casualties.ts'
import { ExposureService } from '../models/exposure-service.ts'
import { resolveGridBase } from '../models/grid-location.ts'
import type { CameraMove, EffectEntity, Study } from '../studies/study.ts'
import { advance, type ClockBounds, type ClockState } from './clock.ts'
import { Count, type Population, type Tally } from './count.ts'
import { stepAt, stepFrom, timelineOf, type StepCamera, type TimelineStep } from './timeline.ts'

/**
 * The engine that plays a study: its clock, its timeline, what is drawn when,
 * and the count of the dead. It knows no interface. An interface reads
 * `snapshot`, is told through `subscribe` when that changes, and drives the
 * study with the methods below; the map it plays on is a `Stage`, and what
 * covers that map is the interface's own business.
 */

/** A detonation or two is worth a flash when the reader steps onto it; a thousand is not. */
const MAX_STEP_FLASHES = 60
/** Map sources are rewritten at most about fifteen times a second; the readout about ten. */
const DRAW_EVERY_MS = 66
const PUBLISH_EVERY_MS = 100

export type Trails = 'keep' | 'fade'

/** Everything a drawing of the study depends on. */
export interface Picture {
  time: number
  burst: Burst
  selected: string | null
  /** True for a moment the running clock has passed since the last picture; never for one it was moved across. */
  crossed: (time: number) => boolean
}

/** Where a study is drawn. */
export interface Stage {
  /** How the tracks are drawn, for the development counters. */
  readonly renderer: string
  /** True while nothing can be drawn, because the browser has taken the graphics away. */
  readonly lost: boolean
  /** Upkeep for every frame, whether or not the clock has moved. */
  frame(time: number, now: number): void
  draw(picture: Picture, now: number): void
  select(id: string | null): void
  setTrails(trails: Trails): void
  flash(effect: EffectEntity): void
  fly(move: CameraMove): void
  flyToStep(camera: StepCamera, durationMs?: number): void
  /** Back to the camera the study opens on. */
  open(): void
  /** A little further round the Earth. */
  drift(): void
  destroy(): void
}

export interface StageEvents {
  onReady: () => void
  onSelect: (id: string | null) => void
}

export interface PlayerOptions {
  /** Study seconds a wall second; 60 by default. */
  rate?: number
  /** Start running as soon as the map is ready. */
  playing?: boolean
  /** Drift round the Earth, and move otherwise only for the cameras the study wrote. */
  orbit?: boolean
  /** Where the people come from; the study's own grid by default. */
  population?: (study: Study) => Promise<Population & { load(): Promise<unknown> }>
}

export interface PlayerSnapshot extends Tally {
  clock: ClockState
  bounds: ClockBounds
  steps: TimelineStep[]
  burst: Burst
  trails: Trails
  selectedId: string | null
  /** The population grid in use, once it has loaded. */
  gridName: string | null
}

async function studyPopulation(study: Study) {
  return new ExposureService(await resolveGridBase(study.populationGrid!), study.exposureWorkers ?? 1)
}

export class StudyPlayer {
  private readonly openingTime: number
  private readonly count: Count
  private readonly listeners = new Set<() => void>()
  private stage: Stage | null = null
  private ready = false
  private clock: ClockState
  private bounds!: ClockBounds
  private steps!: TimelineStep[]
  private burst: Burst
  private trails: Trails = 'fade'
  private selectedId: string | null = null
  private gridName: string | null = null
  /** The step whose camera the map is on, so that dragging within one leaves the reader's own view alone. */
  private cameraStep = -1
  /** The stage is redrawn only when the clock moves, unless something else about the picture has changed. */
  private drawn = false
  /** Where the clock began the run that has not been drawn yet; null when it has not run since the last picture. */
  private runFrom: number | null = null
  private lastFrame = 0
  private lastDraw = Number.NEGATIVE_INFINITY
  private lastPublish = Number.NEGATIVE_INFINITY
  private tallyChanged = false
  private tally: Tally
  private current: PlayerSnapshot
  private readonly perf = { ticks: 0, updateMs: 0, maxUpdateMs: 0, renderer: '' }

  constructor(readonly study: Study, private readonly options: PlayerOptions = {}) {
    this.openingTime = study.startTime ?? Math.max(study.bounds.start, -600)
    this.burst = study.defaultBurst ?? 'air'
    this.clock = { time: this.openingTime, playing: options.playing ?? false, rate: options.rate ?? 60 }
    this.count = new Count(study, () => {
      this.tallyChanged = true
    })
    this.tally = this.count.tally()
    this.layTimeline()
    this.current = this.take()
  }

  /** What the study says now. The same object until something changes. */
  readonly snapshot = (): PlayerSnapshot => this.current

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Put the study on a stage and start it. Returns the way to take it off again. */
  mount(build: (events: StageEvents) => Stage): () => void {
    let request = 0
    const loop = (now: number) => {
      this.frame(now)
      request = requestAnimationFrame(loop)
    }
    const stage = build({
      onReady: () => {
        this.ready = true
        this.drawn = false
        stage.setTrails(this.trails)
        stage.select(this.selectedId)
        this.lastFrame = performance.now()
        request = requestAnimationFrame(loop)
      },
      onSelect: this.select,
    })
    this.stage = stage
    this.cameraStep = this.steps[0]?.camera.kind === 'opening' ? 0 : -1
    this.perf.renderer = stage.renderer
    if (import.meta.env.DEV) Object.assign(window, { __grid84Study: this.study, __grid84Select: this.select, __grid84Perf: this.perf })
    const closePopulation = this.openPopulation()
    return () => {
      cancelAnimationFrame(request)
      closePopulation()
      stage.destroy()
      this.stage = null
      this.ready = false
    }
  }

  /** The grid the dead are counted from, loaded once in a worker. A study goes on without it. */
  private openPopulation(): () => void {
    if (!this.study.populationGrid) return () => undefined
    let closed = false
    let service: (Population & { load(): Promise<unknown> }) | null = null
    const open = async () => {
      service = await (this.options.population ?? studyPopulation)(this.study)
      if (closed) {
        service.destroy()
        return
      }
      if (import.meta.env.DEV) Object.assign(window, { __grid84Exposure: service })
      await service.load()
      if (closed || !service.grid) return
      this.count.use(service)
      const { name, year, licence } = service.grid.source
      this.gridName = `${name} ${year} · ${licence}`
      // A clock already stopped past a detonation would otherwise never count it.
      this.drawn = false
      this.publish()
    }
    open().catch((error: unknown) => {
      if (!closed) console.warn('population grid unavailable', error)
    })
    return () => {
      closed = true
      this.count.use(null)
      service?.destroy()
    }
  }

  setPlaying(playing: boolean): void {
    this.setClock({ playing })
  }

  setRate(rate: number): void {
    this.setClock({ rate })
  }

  setTrails(trails: Trails): void {
    this.trails = trails
    this.stage?.setTrails(trails)
    this.publish()
  }

  /** Switch every detonation that can be either between the air and the ground, and go back to the start. */
  setBurst(burst: Burst): void {
    this.burst = burst
    this.layTimeline()
    this.rewind()
  }

  readonly select = (id: string | null): void => {
    this.selectedId = id
    this.drawn = false
    if (this.ready) this.stage?.select(id)
    this.publish()
  }

  rewind(): void {
    this.count.clear()
    this.cameraStep = 0
    this.setClock({ time: this.openingTime, playing: false })
    this.stage?.open()
  }

  /** Dragging stops the clock and takes the camera to whatever it is passing. */
  scrub(time: number): void {
    this.setClock({ time, playing: false })
    this.follow(stepAt(this.steps, time), 900)
  }

  /** Stepping lands on an event, camera and all; a running clock runs on from there. */
  step(direction: 1 | -1): void {
    const to = stepFrom(this.steps, this.clock.time, direction)
    if (to === null) return
    const { time, detonation } = this.steps[to]
    this.setClock({ time })
    this.follow(to, undefined, true)
    if (!detonation) return
    const due = this.study.entities.filter((e): e is EffectEntity => e.kind === 'effect' && Math.abs(e.time - time) <= 2)
    for (const e of due.slice(0, MAX_STEP_FLASHES)) this.stage?.flash(e)
  }

  /** One frame. `mount` calls it; a test may call it instead. */
  frame(now: number): void {
    const stage = this.stage
    if (!stage || !this.ready) return
    // Slow frames must not slow the study clock: allow up to a second of wall time per frame.
    const elapsed = Math.min(1, (now - this.lastFrame) / 1_000)
    this.lastFrame = now
    // Hold the study while the map has no graphics context: nothing could be drawn, and source updates would be lost.
    if (stage.lost) return
    const previous = this.clock
    const next = advance(previous, elapsed, this.bounds)
    const changed = next !== previous
    this.clock = next
    if (changed) {
      this.runFrom ??= previous.time
      this.moveCamera(stage, previous.time, next.time)
    }
    stage.frame(next.time, now)
    const counting = this.count.follow(next.time, now)
    if ((changed && now - this.lastDraw > DRAW_EVERY_MS) || !this.drawn || (this.runFrom !== null && !next.playing)) this.draw(stage, now, counting)
    this.count.unite(now, next.playing)
    if (this.options.orbit) stage.drift()
    if (changed ? now - this.lastPublish > PUBLISH_EVERY_MS || !next.playing : this.tallyChanged && now - this.lastPublish > PUBLISH_EVERY_MS) {
      this.lastPublish = now
      this.publish()
    }
  }

  private draw(stage: Stage, now: number, counting: boolean): void {
    const started = performance.now()
    const { time } = this.clock
    const from = this.runFrom
    this.runFrom = null
    // Until the count may be taken again the picture is not finished, and is drawn once more.
    this.drawn = counting
    this.lastDraw = now
    stage.draw({ time, burst: this.burst, selected: this.selectedId, crossed: (at) => from !== null && from < at && time >= at }, now)
    if (counting) this.count.add(time, this.burst, this.bounds.end)
    if (import.meta.env.DEV) {
      // Dev-only counters for the main-thread cost of an update, readable as window.__grid84Perf.
      const ms = performance.now() - started
      this.perf.ticks += 1
      this.perf.updateMs += ms
      this.perf.maxUpdateMs = Math.max(this.perf.maxUpdateMs, ms)
    }
  }

  /** The camera moves when the running clock passes a step that has one of its own. */
  private moveCamera(stage: Stage, from: number, to: number): void {
    if (this.options.orbit) {
      for (const event of this.study.events) if (event.camera && from < event.time && to >= event.time) stage.fly(event.camera)
      return
    }
    const at = stepAt(this.steps, to)
    if (at >= 0 && at > stepAt(this.steps, from)) this.follow(at)
  }

  private follow(index: number, durationMs?: number, force = false): void {
    const step = this.steps[Math.max(0, index)]
    if (!this.stage || !step) return
    if (!force && step.cameraFrom === this.cameraStep) return
    this.cameraStep = step.cameraFrom
    this.stage.flyToStep(step.camera, durationMs)
  }

  private layTimeline(): void {
    const { study } = this
    this.bounds = this.burst === 'surface' && study.surfaceBounds ? study.surfaceBounds : study.bounds
    this.steps = timelineOf(study, this.bounds, this.openingTime)
  }

  private setClock(patch: Partial<ClockState>): void {
    this.clock = { ...this.clock, ...patch }
    // A clock that was moved has not run through what it was moved across.
    if (patch.time !== undefined) this.runFrom = null
    this.drawn = false
    this.publish()
  }

  private take(): PlayerSnapshot {
    // Copied only when it has changed, so that an interface can tell by the reference.
    if (this.tallyChanged) this.tally = this.count.tally()
    this.tallyChanged = false
    return { ...this.tally, clock: this.clock, bounds: this.bounds, steps: this.steps, burst: this.burst, trails: this.trails, selectedId: this.selectedId, gridName: this.gridName }
  }

  private publish(): void {
    this.current = this.take()
    for (const listener of this.listeners) listener()
  }
}
