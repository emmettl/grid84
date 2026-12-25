import type { LngLat } from '../geo/geodesy.ts'
import type { CameraMove, EffectEntity, Study } from '../studies/study.ts'
import type { ClockBounds } from './clock.ts'

/**
 * The timeline a study is read along: its own events, in order, each with the
 * camera that shows it.
 *
 * A strike is fifteen minutes of flight and two days of fallout. On a slider
 * where every second is the same width, everything there is to see happens in
 * the first few pixels. So the slider gives the same room to every gap between
 * two events instead, and says that it does. The clock beside it is untouched:
 * only the distance under the reader's thumb changes, never a time.
 */

/** Events closer together than this are one step: an order and the sequence that follows it a second later. */
const SAME_STEP_SECONDS = 2
/** A detonation belongs to an event when it happens within this of it. */
const AT_EVENT_SECONDS = 1.5

const EARTH_CIRCUMFERENCE_METRES = 40_075_017

/** A camera that shows a set of detonations, as a centre and how far out from it they reach. */
export interface Frame {
  center: LngLat
  /** Degrees of arc from the centre that must be in shot. */
  reachDegrees: number
}

export type StepCamera = { kind: 'authored'; move: CameraMove } | { kind: 'framed'; frame: Frame } | { kind: 'opening' }

export interface TimelineStep {
  time: number
  text: string
  /** Something goes off at this step. */
  detonation: boolean
  /** The camera that shows this step: its own, or the last one before it that had one. */
  camera: StepCamera
  /** Which step the camera was set at; moving between steps that share it does not move the camera. */
  cameraFrom: number
}

const RAD = Math.PI / 180

function unit([lon, lat]: LngLat): [number, number, number] {
  return [Math.cos(lat * RAD) * Math.cos(lon * RAD), Math.cos(lat * RAD) * Math.sin(lon * RAD), Math.sin(lat * RAD)]
}

/**
 * The middle of a set of points on the sphere, and the arc that takes in nine
 * tenths of them, so that one base in Alaska does not pull a laydown over
 * Europe out to a hemisphere. Worked on the sphere rather than in longitude
 * and latitude, because these sets cross the date line and the pole.
 */
export function frameOf(points: readonly LngLat[], marginDegrees = 0): Frame | null {
  if (points.length === 0) return null
  const units = points.map(unit)
  const sum = units.reduce((s, u) => [s[0] + u[0], s[1] + u[1], s[2] + u[2]], [0, 0, 0])
  const length = Math.hypot(sum[0], sum[1], sum[2])
  // Points spread evenly round the whole Earth have no middle.
  if (length < 1e-6 * points.length) return null
  const mid = sum.map((v) => v / length)
  const arcs = units.map((u) => Math.acos(Math.max(-1, Math.min(1, u[0] * mid[0] + u[1] * mid[1] + u[2] * mid[2]))) / RAD).sort((a, b) => a - b)
  const reach = arcs[Math.ceil(arcs.length * 0.9) - 1]
  return { center: [Math.atan2(mid[1], mid[0]) / RAD, Math.asin(Math.max(-1, Math.min(1, mid[2]))) / RAD], reachDegrees: reach + marginDegrees }
}

/** The zoom at which a frame's reach fills half of `clearPx` either side of its centre, on the globe seen from above. */
export function zoomForFrame(frame: Frame, clearPx: number): number {
  const radiusPx = Math.max(40, clearPx / 2)
  // Past about seventy degrees the edge of the globe is the limit, not the points.
  const span = Math.sin(Math.min(70, Math.max(0.01, frame.reachDegrees)) * RAD) * (EARTH_CIRCUMFERENCE_METRES / (2 * Math.PI))
  const cos = Math.max(0.2, Math.cos(frame.center[1] * RAD))
  return Math.max(0.6, Math.min(12, Math.log2((EARTH_CIRCUMFERENCE_METRES * cos * radiusPx) / (512 * span))))
}

/** Degrees of arc to the outermost ring a weapon draws, with half as much again for air. */
function marginOf(effects: EffectEntity[]): number {
  const outermost = Math.max(0, ...effects.flatMap((e) => e.effects.rings.map((r) => r.radius)))
  return (outermost * 1.5 * 360) / EARTH_CIRCUMFERENCE_METRES
}

/** True when a camera that fits a box already has these points in it. */
function alreadyInShot(camera: StepCamera, points: LngLat[]): boolean {
  if (camera.kind !== 'authored' || !camera.move.fit || camera.move.fit.length < 2) return false
  const lons = camera.move.fit.map((p) => p[0])
  const lats = camera.move.fit.map((p) => p[1])
  const [west, east, south, north] = [Math.min(...lons), Math.max(...lons), Math.min(...lats), Math.max(...lats)]
  return points.every(([lon, lat]) => lon >= west && lon <= east && lat >= south && lat <= north)
}

/**
 * The steps of a study within its bounds: where it opens, every event, and its
 * end. An event with a camera of its own uses it. One that marks a detonation
 * and has none is given a camera on what is struck from then until the next
 * step, by the side whose weapon it is. Any other keeps the camera it finds.
 */
export function timelineOf(study: Study, bounds: ClockBounds, openingTime: number): TimelineStep[] {
  const events = study.events.filter((e) => e.time >= bounds.start && e.time <= bounds.end).sort((a, b) => a.time - b.time)
  const groups: Array<{ time: number; first: number; text: string; move?: CameraMove }> = []
  for (const e of events) {
    const last = groups[groups.length - 1]
    if (last && e.time - last.first <= SAME_STEP_SECONDS) {
      // The step stands at the last of its events, so that stopping on it has all of them in the log.
      last.time = e.time
      last.move = e.camera ?? last.move
    } else groups.push({ time: e.time, first: e.time, text: e.text, move: e.camera })
  }
  if (!groups.some((g) => Math.abs(g.time - openingTime) <= SAME_STEP_SECONDS)) {
    groups.push({ time: openingTime, first: openingTime, text: 'OPENING' })
    groups.sort((a, b) => a.time - b.time)
  }
  const final = groups[groups.length - 1]
  if (bounds.end - final.time > SAME_STEP_SECONDS) groups.push({ time: bounds.end, first: bounds.end, text: 'END OF THE RUN' })
  else final.time = bounds.end

  const effects = study.entities.filter((e): e is EffectEntity => e.kind === 'effect').sort((a, b) => a.time - b.time)
  const lastEffect = effects.length > 0 ? effects[effects.length - 1].time : Number.NaN
  const steps: TimelineStep[] = []
  let camera: StepCamera = { kind: 'opening' }
  let cameraFrom = 0
  groups.forEach((g, i) => {
    const at = effects.filter((e) => e.time >= g.first - AT_EVENT_SECONDS && e.time <= g.time + AT_EVENT_SECONDS)
    if (g.move) {
      camera = { kind: 'authored', move: g.move }
      cameraFrom = i
    } else if (at.length > 0) {
      const side = at[0].side ?? 'attacker'
      const until = groups[i + 1]?.first ?? Number.POSITIVE_INFINITY
      // The last detonation of all is the end of the account, so it shows everything that was struck.
      const shown = at.some((e) => e.time === lastEffect) ? effects : effects.filter((e) => (e.side ?? 'attacker') === side && e.time >= g.first - AT_EVENT_SECONDS && e.time < until)
      const centres = shown.map((e) => e.center)
      const frame = alreadyInShot(camera, centres) ? null : frameOf(centres, marginOf(shown))
      if (frame) {
        camera = { kind: 'framed', frame }
        cameraFrom = i
      }
    }
    steps.push({ time: g.time, text: g.text, detonation: at.length > 0, camera, cameraFrom })
  })
  return steps
}

/** The step the clock is on or past; -1 before the first. */
export function stepAt(steps: readonly TimelineStep[], time: number): number {
  let i = -1
  while (i + 1 < steps.length && steps[i + 1].time <= time + 0.5) i += 1
  return i
}

/** The next step after the clock, or the one before it; null at either end. */
export function stepFrom(steps: readonly TimelineStep[], time: number, direction: 1 | -1): number | null {
  const at = stepAt(steps, time)
  // Going back from between two steps returns to the one just passed.
  const to = direction === 1 ? at + 1 : at >= 0 && time > steps[at].time + 0.5 ? at : at - 1
  return to >= 0 && to < steps.length ? to : null
}

function marks(steps: readonly TimelineStep[], bounds: ClockBounds): number[] {
  const times = steps.map((s) => s.time)
  if (times.length === 0 || times[0] > bounds.start) times.unshift(bounds.start)
  if (times[times.length - 1] < bounds.end) times.push(bounds.end)
  return times
}

/** Where a time falls along the slider, 0 to 1, when every gap between two steps is the same width. */
export function positionOf(steps: readonly TimelineStep[], bounds: ClockBounds, time: number): number {
  const m = marks(steps, bounds)
  if (m.length < 2 || time <= m[0]) return 0
  if (time >= m[m.length - 1]) return 1
  const i = m.findIndex((t) => t > time) - 1
  return (i + (time - m[i]) / (m[i + 1] - m[i])) / (m.length - 1)
}

/** The time at a place along the slider: the inverse of `positionOf`. */
export function timeAt(steps: readonly TimelineStep[], bounds: ClockBounds, position: number): number {
  const m = marks(steps, bounds)
  if (m.length < 2) return m[0] ?? bounds.start
  const x = Math.max(0, Math.min(1, position)) * (m.length - 1)
  const i = Math.min(m.length - 2, Math.floor(x))
  return m[i] + (x - i) * (m[i + 1] - m[i])
}
