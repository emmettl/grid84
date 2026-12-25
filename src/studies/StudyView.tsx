import { OutcomePanel } from './OutcomePanel.tsx'
import { ProvenancePanel } from './ProvenancePanel.tsx'
import { fmt, STAY_HOURS, type Outcomes, type FalloutOutcomes, type Unions } from './readouts.ts'
import { Marker, type ExpressionSpecification, type Map as MapLibreMap } from 'maplibre-gl'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { advance, formatStudyTime, type ClockState } from '../engine/clock.ts'
import { stepAt, stepFrom, timelineOf, zoomForFrame, type StepCamera } from '../engine/timeline.ts'
import type { LngLat } from '../geo/geodesy.ts'
import { geodesicCircle } from '../geo/shapes.ts'
import { createBaseMap, installTerrainSync } from '../map/base.ts'
import { addLastingLayer, contextLost } from '../map/context-loss.ts'
import { installEvidenceLayers, setSourceData, SOURCES, type EvidenceFeature } from '../map/evidence-layers.ts'
import { ALARM_HATCH, ensureAlarmHatch } from '../map/hatch.ts'
import { useFold } from '../hud/collapse.ts'
import { ReadingSheet } from '../hud/sheets.tsx'
import { Timeline } from './Timeline.tsx'
import { TrackLayer, TRAIL_FADE_SECONDS, TRAIL_HOLD_SECONDS } from '../map/track-layer.ts'
import { prepareTracks, type TrackSpec } from '../map/track-scene.ts'
import { applyBands, bandPopulations, OTA_BANDS, outcome, radiusForPsi, type Burst } from '../models/casualties.ts'
import { thirdDegreeBurnRadiusMetres } from '../models/blast.ts'
import { acuteMortality, plume } from '../models/fallout.ts'
import { resolveGridBase } from '../models/grid-location.ts'
import { ExposureService } from '../models/exposure-service.ts'
import type { UnionDetonation } from '../models/exposure.ts'
import { EvidenceLegend } from './EvidenceLegend.tsx'
import { busIdOf, launchedFrom, missileOf } from './missile.ts'
import type { CameraMove, Entity, LabelAnchor, Study } from './study.ts'

const RATES = [1, 10, 60, 600, 3_600]
/**
 * Hours after a burst at which the fallout count is brought up to date. The
 * dose accumulates from arrival, so the figure grows through the study
 * instead of arriving whole at the end; these are the steps it is recomputed
 * at, since each one costs a pass over the grid.
 */
const FALLOUT_STAGES = [1, 2, 4, 8, 16, 24, 36, 48, 72, 96]
/** The OTA bands' fatal and injured fractions, for the union. */
const BAND_FRACTIONS = OTA_BANDS.map((b) => ({ fatal: b.fatal, injured: b.injured }))

/**
 * The part of the map the panels leave clear. On a wide screen the study's
 * panels take a column each side; on a phone they take the top and the
 * bottom. A camera that fits its points to the whole canvas puts them
 * under a panel, so the padding is measured from the panels themselves.
 */
/** How long the converging mark takes; matched by the keyframes in the stylesheet. */
const RETICLE_MS = 1_900
/** How long the detonation burst takes; matched by the keyframes in the stylesheet. */
const BURST_MS = 1_500

/**
 * The moment of arrival.
 *
 * The engine's own radial flash is drawn in the track layer and was the only
 * thing marking a detonation; once the rings were drawn at full strength it
 * was lost under them, and the instant a warhead arrived stopped reading as
 * an instant at all. This is the punctuation: a white core that blows out
 * and two shock rings running out behind it, over in a second and a half,
 * leaving the rings it announced.
 *
 * It is a drawn moment and not a measurement — the rings beneath it are the
 * measurement — so it carries no figure and nothing on the readout depends
 * on it. Only studies that draw their rings get one, which is the same
 * bound that keeps a two-thousand-detonation study from trying.
 */
function detonationBurst(map: MapLibreMap, position: LngLat, yieldKt: number): void {
  const el = document.createElement('div')
  el.className = 'detonation-burst'
  el.setAttribute('aria-hidden', 'true')
  // A megatonne blows out wider than a kilotonne, by the cube root the blast
  // radius itself goes as, so the mark is in proportion without being to scale.
  el.style.setProperty('--burst-scale', String(Math.max(0.6, Math.min(2.2, Math.cbrt(Math.max(1, yieldKt)) / 6))))
  el.innerHTML = '<span class="detonation-core"></span><span class="detonation-shock"></span><span class="detonation-shock detonation-shock--late"></span>'
  const marker = new Marker({ element: el, anchor: 'center' }).setLngLat([position[0], position[1]]).addTo(map)
  window.setTimeout(() => marker.remove(), BURST_MS + 120)
}

/**
 * The targeting mark: four corner brackets that converge on a point and a ring
 * that collapses into it, once, when the aim point is placed. It is a piece of
 * theatre and is meant to be — the point of the prelude is to show that a
 * place has been *chosen* — but it draws nothing that outlives it and carries
 * no figure, so nothing on the readout depends on it.
 */
function reticle(map: MapLibreMap, position: LngLat): void {
  const el = document.createElement('div')
  el.className = 'aim-reticle'
  el.setAttribute('aria-hidden', 'true')
  el.innerHTML = '<span class="aim-reticle-ring"></span><i></i><i></i><i></i><i></i>'
  const marker = new Marker({ element: el, anchor: 'center' }).setLngLat([position[0], position[1]]).addTo(map)
  window.setTimeout(() => marker.remove(), RETICLE_MS + 120)
}

/**
 * The clear space, as padding a fit can actually use. The panels can take two
 * thirds of a wide screen, and MapLibre cannot frame anything in what that
 * leaves — it returns no camera rather than a bad one, and the move silently
 * does not happen. So the padding is clamped to leave at least two fifths of
 * each axis: the camera then frames the box a little off-centre rather than
 * not at all, which is the better failure. A phone's panels are above and below
 * the map and leave it a band less than that; there the band is what is framed,
 * because anything outside it is behind a panel.
 */
function fitPadding(map: MapLibreMap): { top: number; bottom: number; left: number; right: number } {
  const pad = clearPadding(map)
  const canvas = map.getCanvas()
  const w = canvas.clientWidth
  const h = canvas.clientHeight
  const squeeze = (a: number, b: number, extent: number, share = 0.6) => {
    const allowed = extent * share
    if (a + b <= allowed || a + b === 0) return [a, b] as const
    const k = allowed / (a + b)
    return [Math.round(a * k), Math.round(b * k)] as const
  }
  const [left, right] = squeeze(pad.left, pad.right, w)
  const [top, bottom] = squeeze(pad.top, pad.bottom, h, w <= 700 ? 0.82 : 0.6)
  return { top, bottom, left, right }
}

/**
 * A zoom that frames a set of points across the clear width, for the case
 * where MapLibre declines to work one out. At zoom z a 512-pixel tile spans
 * the world, so the scale is 40,075 km · cos φ / (512 · 2^z) metres a pixel.
 */
function zoomForSpan(map: MapLibreMap, points: LngLat[]): number {
  const lons = points.map((p) => p[0])
  const lats = points.map((p) => p[1])
  const lat = (Math.min(...lats) + Math.max(...lats)) / 2
  const pad = fitPadding(map)
  const clearPx = Math.max(120, map.getCanvas().clientWidth - pad.left - pad.right)
  const spanDeg = Math.max(Math.max(...lons) - Math.min(...lons), (Math.max(...lats) - Math.min(...lats)) * 1.6, 0.01)
  const spanMetres = (spanDeg / 360) * 40_075_017 * Math.max(0.2, Math.cos((lat * Math.PI) / 180))
  return Math.max(0.6, Math.min(16, Math.log2((40_075_017 * Math.cos((lat * Math.PI) / 180) * clearPx) / (512 * spanMetres))))
}

function clearPadding(map: MapLibreMap): { top: number; bottom: number; left: number; right: number } {
  const canvas = map.getCanvas()
  const w = canvas.clientWidth
  const h = canvas.clientHeight
  const margin = Math.max(24, Math.round(Math.min(w, h) * 0.06))
  const hud = document.querySelector('.study-hud')
  const fallback = { top: margin, bottom: margin, left: margin, right: margin }
  if (!hud) return fallback
  const wide = w > 700
  // The panels, wherever they sit in the markup. A wrapper that generates no box
  // of its own — the sheet, which is display:contents on a wide screen — is
  // stepped through rather than measured, or the camera would forget that the
  // log and the outcome are standing over the map.
  const collect = (parent: Element): HTMLElement[] =>
    [...parent.children].flatMap((el) => {
      if (!(el instanceof HTMLElement)) return []
      if (el.offsetWidth > 0 && el.offsetHeight > 0) return [el]
      return el.children.length > 0 ? collect(el) : []
    })
  const panels = collect(hud)
  if (panels.length === 0) return fallback
  const box = hud.getBoundingClientRect()
  if (wide) {
    // Columns: the widest panel on each side, and only panels that leave the middle clear.
    const left = Math.max(0, ...panels.filter((el) => el.getBoundingClientRect().right < box.left + w * 0.45).map((el) => el.getBoundingClientRect().right - box.left))
    const right = Math.max(0, ...panels.filter((el) => el.getBoundingClientRect().left > box.left + w * 0.55).map((el) => box.right - el.getBoundingClientRect().left))
    return { top: margin, bottom: margin, left: Math.min(Math.round(left) + margin, Math.round(w * 0.42)), right: Math.min(Math.round(right) + margin, Math.round(w * 0.42)) }
  }
  // Stacked: the panels above and below whatever middle band is left.
  const top = Math.max(0, ...panels.filter((el) => el.getBoundingClientRect().bottom < box.top + h * 0.5).map((el) => el.getBoundingClientRect().bottom - box.top))
  const bottom = Math.max(0, ...panels.filter((el) => el.getBoundingClientRect().top > box.top + h * 0.5).map((el) => box.bottom - el.getBoundingClientRect().top))
  // Each up to a little over half: the readout sheet alone is that tall with the navigation under it.
  return { top: Math.min(Math.round(top) + margin, Math.round(h * 0.56)), bottom: Math.min(Math.round(bottom) + margin, Math.round(h * 0.56)), left: margin, right: margin }
}

/** A detonation or two is worth a flash when the reader steps onto it; a thousand is not. */
const MAX_STEP_FLASHES = 60

/**
 * Fly to a camera a study wrote.
 *
 * Fit the points that matter into the part of the map the panels leave clear.
 * Two things can stop that working and both have to be handled, because a
 * study's camera is data and data must not be able to stop the engine.
 *
 * The panels can leave too little canvas: on a wide screen they take nine
 * hundred pixels of a fourteen hundred pixel map, and a box spanning
 * seventy-five degrees of longitude does not go into what is left. MapLibre
 * answers that by returning no camera at all rather than by throwing, so the
 * result is checked and not merely tried. And under the globe projection a box
 * spanning much of a hemisphere makes it throw from inside fitBounds.
 *
 * Either way the fallback flies to the stated centre at a zoom that actually
 * frames the box, rather than at the camera's zoom, which for a fitted move is
 * only the cap on how close it may go.
 */
function flyCamera(map: MapLibreMap, c: CameraMove, durationMs = c.durationMs ?? 4_000): void {
  const duration = reducedMotion() ? 0 : durationMs
  const padding = fitPadding(map)
  if (c.fit && c.fit.length > 1) {
    const lons = c.fit.map((p) => p[0])
    const lats = c.fit.map((p) => p[1])
    const box: [[number, number], [number, number]] = [
      [Math.min(...lons), Math.min(...lats)],
      [Math.max(...lons), Math.max(...lats)],
    ]
    // Absolute, because the map already carries the panels' padding and would otherwise add it a second time and find no room.
    const options = { padding, pitch: c.pitch ?? 0, bearing: c.bearing ?? 0, duration, maxZoom: c.zoom, essential: true, absolutePadding: true }
    try {
      if (map.cameraForBounds(box, options)) {
        map.fitBounds(box, options)
        return
      }
    } catch {
      // the stated centre will do
    }
  }
  const zoom = c.fit && c.fit.length > 1 ? Math.min(c.zoom, zoomForSpan(map, c.fit)) : c.zoom
  map.flyTo({ center: [c.center[0], c.center[1]], zoom, padding, pitch: c.pitch ?? 0, bearing: c.bearing ?? 0, duration, essential: true })
}

function reducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Fly to the camera of a step on the timeline, whichever way it came by it. */
function flyToStep(map: MapLibreMap, camera: StepCamera, view: Study['view'], durationMs?: number): void {
  if (camera.kind === 'authored') return flyCamera(map, camera.move, durationMs)
  if (camera.kind === 'opening') return flyCamera(map, { center: view.center, zoom: view.zoom }, durationMs ?? 2_000)
  const pad = fitPadding(map)
  const canvas = map.getCanvas()
  const clear = Math.min(canvas.clientWidth - pad.left - pad.right, canvas.clientHeight - pad.top - pad.bottom)
  flyCamera(map, { center: camera.frame.center, zoom: zoomForFrame(camera.frame, clear) }, durationMs ?? 3_000)
}

/** Studies with more tracks than this draw them through the WebGL layer instead of GeoJSON sources. */
export const GL_TRACK_THRESHOLD = 100

function staticFeatures(study: Study) {
  const paths: EvidenceFeature[] = []
  const sites: EvidenceFeature[] = []
  const rings: EvidenceFeature[] = []
  for (const e of study.entities) {
    if (e.kind === 'track') {
      if (e.reveal === 'full') paths.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: e.track.geometry().map((p) => [p[0], p[1]]) }, properties: { evidence: e.route.evidence, id: e.id } })
    } else if (e.kind === 'site') {
      if (e.appearsAt !== undefined) continue
      sites.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [e.position[0], e.position[1]] }, properties: { evidence: e.evidence, id: e.id } })
      if (e.uncertaintyMetres) {
        rings.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: geodesicCircle(e.position, e.uncertaintyMetres).map((p) => [p[0], p[1]]) },
          properties: { evidence: e.evidence === 'withheld' ? 'withheld' : 'inferred', id: `${e.id}-ring` },
        })
      }
    }
  }
  return { paths, sites, rings }
}

/** An effect with plume assumptions follows the burst switch; one without keeps the burst its study gave it. */
function modeOf(e: Entity & { kind: 'effect' }, burst: Burst): Burst {
  return e.fallout ? burst : (e.burst ?? burst)
}

function effectRings(e: Entity & { kind: 'effect' }, mode: Burst) {
  const burst = modeOf(e, mode)
  if (burst === 'air') return e.effects.rings
  // Surface burst: overpressure rings shrink to the contact-burst radii; thermal and fireball rings are kept as drawn.
  return e.effects.rings.map((r) => (r.key.startsWith('psi') ? { ...r, radius: radiusForPsi(e.effects.yieldKt, Number(r.key.slice(3)), 'surface') } : r))
}

function trackSpecs(study: Study): TrackSpec[] {
  const specs: TrackSpec[] = []
  for (const e of study.entities) {
    if (e.kind === 'track') specs.push({ id: e.id, track: e.track, route: e.route.evidence, evidence: e.evidence, side: e.side ?? 'attacker', vehicle: e.vehicle ?? 'missile', reveal: e.reveal })
  }
  return specs
}

/** Timed geometry for the GeoJSON sources. `tracks` is false when the WebGL layer draws vehicles and flown paths. */
function timedFeatures(study: Study, time: number, burst: Burst, selectedId: string | null, tracks: boolean) {
  const vehicles: EvidenceFeature[] = []
  const rings: EvidenceFeature[] = []
  const areas: EvidenceFeature[] = []
  const paths: EvidenceFeature[] = []
  const flashes: EvidenceFeature[] = []
  /** True when something drawn here changes continuously with time, such as a spreading plume. */
  let animated = false
  for (const e of study.entities) {
    if (e.kind === 'track') {
      if (!tracks) continue
      const p = e.track.positionAt(time)
      if (p) vehicles.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [p[0], p[1]] }, properties: { evidence: e.evidence, id: e.id, side: e.side ?? 'attacker', vehicle: e.vehicle ?? 'missile', heading: e.vehicle === 'aircraft' ? (e.track.headingAt(time) ?? 0) : 0 } })
      if (e.reveal === 'progressive') {
        const flown = e.track.geometryUntil(time)
        if (flown.length > 1) paths.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: flown.map((q) => [q[0], q[1]]) }, properties: { evidence: e.route.evidence, id: e.id } })
      }
    } else if (e.kind === 'effect' && time >= e.time) {
      if (e.compact && e.id !== selectedId) {
        // One mark per detonation, radius from the 5 psi ring so it scales with yield; the full ring set only when selected, plumes always.
        const r5 = drawnRadius(e, burst, 'psi5')
        flashes.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [e.center[0], e.center[1]] }, properties: { evidence: 'modelled', id: e.id, radiusMetres: r5, age: time - e.time, side: e.side ?? 'attacker' } })
        // And the one ring that carries the aggregate: five pounds a square
        // inch, where ordinary buildings come down. A laydown of forty-eight
        // drawn as forty-eight marks says where the weapons went and nothing
        // about what they did between them; the overlapping discs are the
        // ground destroyed, and that is the thing a laydown is for. The other
        // five rings stay behind the selection, because six times forty-eight
        // is not a picture of anything.
        rings.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: geodesicCircle(e.center, r5).map((p) => [p[0], p[1]]) },
          properties: { evidence: 'modelled', id: `${e.id}-psi5`, aggregate: true },
        })
        if (burst === 'surface' && e.fallout) {
          animated = true
          const contours = plume({ center: e.center, yieldKt: e.effects.yieldKt, fissionFraction: e.fallout.fissionFraction, windMph: e.fallout.windMph, downwindBearingDeg: e.fallout.downwindBearingDeg, untilHours: e.fallout.untilHours, shearDeg: e.fallout.shearDeg, terrainFactor: e.fallout.terrainFactor, reachedHours: (time - e.time) / 3_600 })
          for (const c of [...contours].reverse()) areas.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [c.ring.map((p) => [p[0], p[1]])] }, properties: { evidence: 'modelled', id: `${e.id}-plume-${c.key}`, dose: c.radsPerHour } })
        }
        continue
      }
      const drawn = effectRings(e, burst)
      for (const ring of drawn) {
        const coords = geodesicCircle(e.center, ring.radius).map((p) => [p[0], p[1]])
        rings.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { evidence: 'modelled', id: `${e.id}-${ring.key}` } })
      }
      const outer = drawn.reduce((a, b) => (b.radius > a.radius ? b : a))
      areas.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [geodesicCircle(e.center, outer.radius).map((p) => [p[0], p[1]])] }, properties: { evidence: 'modelled', id: `${e.id}-area` } })
      if (burst === 'surface' && e.fallout) {
        animated = true
        const hoursSince = (time - e.time) / 3_600
        const contours = plume({ center: e.center, yieldKt: e.effects.yieldKt, fissionFraction: e.fallout.fissionFraction, windMph: e.fallout.windMph, downwindBearingDeg: e.fallout.downwindBearingDeg, untilHours: e.fallout.untilHours, shearDeg: e.fallout.shearDeg, terrainFactor: e.fallout.terrainFactor, reachedHours: hoursSince })
        for (const c of [...contours].reverse()) {
          // The dose is what tells the layers this is fallout and not a blast
          // ring, so it must be carried here as well as on the compact path —
          // without it a plume drawn beside its own rings comes out in the
          // effect red and the two become one wash again.
          areas.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [c.ring.map((p) => [p[0], p[1]])] }, properties: { evidence: 'modelled', id: `${e.id}-plume-${c.key}`, dose: c.radsPerHour } })
          rings.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: c.ring.map((p) => [p[0], p[1]]) }, properties: { evidence: 'modelled', id: `${e.id}-plume-${c.key}-line`, dose: c.radsPerHour } })
        }
      }
    }
  }
  return { vehicles, rings, areas, paths, flashes, animated }
}

function drawnRadius(e: Entity & { kind: 'effect' }, burst: Burst, key: string): number {
  const ring = effectRings(e, burst).find((r) => r.key === key)
  return ring ? ring.radius : 0
}

function labelOffset(anchor: LabelAnchor): [number, number] {
  switch (anchor) {
    case 'left':
      return [10, 0]
    case 'right':
      return [-10, 0]
    case 'top':
      return [0, 12]
    case 'bottom':
      return [0, -12]
    case 'bottom-left':
      return [6, -8]
    case 'top-left':
      return [6, 8]
  }
}

function labelElement(entity: Entity, onSelect: (id: string) => void): HTMLElement {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = `ev-label ev-label--${entity.evidence}${entity.kind === 'site' && entity.appearsAt !== undefined ? ' ev-label--appears' : ''}`
  el.innerHTML = `<span class="ev-label-name"></span><span class="ev-label-designation"></span>`
  ;(el.firstChild as HTMLElement).textContent = entity.name
  ;(el.lastChild as HTMLElement).textContent = entity.designation
  el.addEventListener('click', (event) => {
    event.stopPropagation()
    onSelect(entity.id)
  })
  return el
}

/** What a study reports when the loop runs it to its end. */
export interface LoopSide {
  name: string
  detonations: number
  /** Dead by the union in sequence where the grid was summed, else the per-target sum with fire; null when nothing was computed. */
  dead: number | null
  injured: number | null
  method: 'union' | 'summed' | 'none'
}
export interface LoopResult {
  attacker: LoopSide
  defender: LoopSide
}
/** Driving the study from outside: run at this rate from the start, orbit the camera, and report when the clock and the sums have finished. */
export interface LoopOptions {
  rate: number
  onFinished: (result: LoopResult) => void
}

export function StudyView({ study, loop, autoplay }: { study: Study; loop?: LoopOptions; autoplay?: { rate: number } }) {
  const loopRef = useRef<LoopOptions | undefined>(loop)
  useEffect(() => {
    loopRef.current = loop
  }, [loop])
  const finished = useRef(false)
  const container = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MapLibreMap | null>(null)
  const markers = useRef<Map<string, Marker>>(new Map())
  const terrainSync = useRef<((force?: boolean) => void) | null>(null)
  const trackLayer = useRef<TrackLayer | null>(null)
  const flashLayer = useRef<TrackLayer | null>(null)
  /** Whether flown trails fade behind the vehicles; on by default where the WebGL layer draws them. */
  const [trails, setTrails] = useState<'keep' | 'fade'>('fade')
  const trailsRef = useRef(trails)
  /** Sources are rewritten only when the clock moves, and once on first paint. */
  const primed = useRef(false)
  const exposureService = useRef<ExposureService | null>(null)
  const computed = useRef<Set<string>>(new Set())
  const [outcomes, setOutcomes] = useState<Outcomes>({})
  const [burst, setBurst] = useState<Burst>(study.defaultBurst ?? 'air')
  const burstRef = useRef<Burst>(study.defaultBurst ?? 'air')
  const falloutComputed = useRef<Set<string>>(new Set())
  /** Detonations due but not yet added to their side's union, and what the unions say so far. */
  const unionQueue = useRef<Record<'attacker' | 'defender', UnionDetonation[]>>({ attacker: [], defender: [] })
  const unionBusy = useRef<Record<'attacker' | 'defender', boolean>>({ attacker: false, defender: false })
  const unionCount = useRef<Record<'attacker' | 'defender', number>>({ attacker: 0, defender: 0 })
  const [unions, setUnions] = useState<Unions>({})
  const unionPlumes = useRef<Record<'attacker' | 'defender', number>>({ attacker: 0, defender: 0 })
  /** The latest study time anything has been counted up to; the clock behind it means the count is of things that have not happened. */
  const countedTo = useRef(Number.NEGATIVE_INFINITY)
  /** Raised when the count is thrown away, so an answer still on its way from the worker is not added to the next one. */
  const countEpoch = useRef(0)
  const resetUnions = () => {
    unionQueue.current = { attacker: [], defender: [] }
    unionCount.current = { attacker: 0, defender: 0 }
    unionPlumes.current = { attacker: 0, defender: 0 }
    unionBusy.current = { attacker: false, defender: false }
    setUnions({})
    const service = exposureService.current
    if (service) for (const side of ['attacker', 'defender'] as const) service.unionReset(side).catch(() => undefined)
  }
  const clearCount = () => {
    countEpoch.current += 1
    countedTo.current = Number.NEGATIVE_INFINITY
    computed.current.clear()
    falloutComputed.current.clear()
    falloutStage.current.clear()
    setOutcomes({})
    setFalloutOutcomes({})
    resetUnions()
  }
  const [falloutOutcomes, setFalloutOutcomes] = useState<FalloutOutcomes>({})
  /** The stage each plume's count has been carried to, hours after its burst. */
  const falloutStage = useRef<Map<string, number>>(new Map())
  const [gridName, setGridName] = useState<string | null>(null)
  const effectCount = useMemo(() => study.entities.filter((e) => e.kind === 'effect').length, [study])
  // The toggles and the variants fold away; the clock, the transport and the scrubber do not.
  const fold = useFold('study')
  const sums = useMemo(() => {
    const sideOf: Record<string, 'attacker' | 'defender'> = {}
    const totals = { attacker: 0, defender: 0 }
    for (const e of study.entities) {
      if (e.kind !== 'effect') continue
      const side = e.side ?? 'attacker'
      sideOf[e.id] = side
      totals[side] += 1
    }
    const forSide = (side: 'attacker' | 'defender') => {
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
  }, [outcomes, falloutOutcomes, study])
  const aggregate = { ...sums.attacker, computed: sums.all }
  const defence = sums.defender
  const bounds = burst === 'surface' && study.surfaceBounds ? study.surfaceBounds : study.bounds
  const boundsRef = useRef(bounds)

  useEffect(() => {
    boundsRef.current = bounds
  }, [bounds])
  const openingTime = study.startTime ?? Math.max(study.bounds.start, -600)
  const steps = useMemo(() => timelineOf(study, bounds, openingTime), [study, bounds, openingTime])
  const stepsRef = useRef(steps)
  /** The step whose camera the map is on, so that dragging within one leaves the reader's own view alone. */
  const cameraStep = useRef(steps[0]?.camera.kind === 'opening' ? 0 : -1)
  useEffect(() => {
    stepsRef.current = steps
  }, [steps])
  const followStep = useCallback((index: number, durationMs?: number, force = false) => {
    const map = mapRef.current
    const step = stepsRef.current[Math.max(0, index)]
    if (!map || !step) return
    if (!force && step.cameraFrom === cameraStep.current) return
    cameraStep.current = step.cameraFrom
    flyToStep(map, step.camera, study.view, durationMs)
  }, [study.view])
  const initialClock: ClockState = { time: openingTime, playing: !!loop || !!autoplay, rate: loop?.rate ?? autoplay?.rate ?? 60 }
  const clockRef = useRef<ClockState>(initialClock)
  const [clock, setClock] = useState<ClockState>(initialClock)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selectedRef = useRef<string | null>(null)
  const focusMarker = useRef<Marker | null>(null)
  useEffect(() => {
    // Development handles for driving a selection from the console.
    if (!import.meta.env.DEV) return
    const w = window as unknown as { __grid84Study?: Study; __grid84Select?: (id: string | null) => void }
    w.__grid84Study = study
    w.__grid84Select = setSelectedId
  }, [study])
  const missile = useMemo(() => missileOf(study, selectedId), [study, selectedId])
  const launch = useMemo(() => launchedFrom(study, selectedId), [study, selectedId])
  useEffect(() => {
    selectedRef.current = selectedId
    primed.current = false
    // The selected vehicle, or the vehicles that delivered the selected detonation, come back out of the fade; the rest of the
    // missile, the bus and its other warheads, comes half way, as do the vehicles a selected launch point sent.
    const e = study.entities.find((x) => x.id === selectedId)
    const lit = e?.kind === 'track' ? [e.id] : e?.kind === 'effect' ? (e.deliveredBy ?? []) : launch ? launch.tracks.map((t) => t.id) : []
    const faint = missile ? [missile.bus.id, ...missile.vehicles.map((v) => v.id)].filter((id) => !lit.includes(id)) : launch ? launch.vehicles.map((v) => v.id) : []
    trackLayer.current?.setHighlight(lit, faint)
    // The other detonations of the missile, or everything the launch point hit, ringed; the bus separation marked.
    const map = mapRef.current
    const targets = (missile?.effects ?? launch?.effects ?? []).filter((x) => x.id !== selectedId)
    const features: EvidenceFeature[] = targets.map((x) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [x.center[0], x.center[1]] }, properties: { evidence: 'modelled', id: x.id, role: 'target' } }))
    if (missile) features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [missile.separation.position[0], missile.separation.position[1]] }, properties: { evidence: 'modelled', id: `${missile.bus.id}-separation`, role: 'separation' } })
    if (map?.getSource('ev-focus')) setSourceData(map, 'ev-focus', features)
    focusMarker.current?.remove()
    focusMarker.current = null
    if (missile && map) {
      const el = document.createElement('div')
      el.className = 'ev-focus-label'
      el.textContent = missile.kind === 'aircraft' ? `RELEASE · ${formatStudyTime(missile.separation.time)} · ${missile.vehicles.length} MISSILE${missile.vehicles.length > 1 ? 'S' : ''}` : `BUS SEPARATION · ${formatStudyTime(missile.separation.time)} · ${Math.round(missile.separation.altitude / 1000)} KM · ${missile.vehicles.length} RV`
      focusMarker.current = new Marker({ element: el, anchor: 'left', offset: [10, 0] }).setLngLat([missile.separation.position[0], missile.separation.position[1]]).addTo(map)
    }
  }, [selectedId, study, missile, launch])
  const [ready, setReady] = useState(false)

  /**
   * A study names the tab. A lab built as a study does not — the evidence lab
   * is a lab and its tab should read like the other labs' rather than
   * shouting a study's title at the tab strip, so it declines the honour.
   */
  useEffect(() => {
    if (study.id.startsWith('lab-')) return
    document.title = `Grid/84 · ${study.title.replace(/\s+/g, ' ')}`
  }, [study])
  /** The longest deposition window any of this study's plumes has, hours; the fallout count stops rising there. */
  const falloutHorizon = useMemo(() => Math.max(0, ...study.entities.map((e) => (e.kind === 'effect' && e.fallout ? e.fallout.untilHours : 0))), [study])
  const statics = useMemo(() => staticFeatures(study), [study])
  // Buses and carrier aircraft: the tracks that release other tracks; their ends are the separation and release points.
  const buses = useMemo(() => {
    const parents = new Set(study.entities.filter((e) => e.kind === 'track' && busIdOf(e.id) !== e.id).map((e) => busIdOf(e.id)))
    return study.entities.filter((e): e is Extract<Entity, { kind: 'track' }> => e.kind === 'track' && parents.has(e.id)).map((e) => {
      const child = study.entities.find((c): c is Extract<Entity, { kind: 'track' }> => c.kind === 'track' && busIdOf(c.id) === e.id && c.id !== e.id)
      const at = child ? child.track.waypoints[0] : e.track.waypoints[e.track.waypoints.length - 1]
      // The altitude matters: burnout is 200 km up and separation not much
      // lower, and a mark drawn at the ground beneath them is not on the trail.
      return { id: e.id, time: at.time, position: at.position, altitude: at.altitude ?? 0, kind: child && /-cm\d+$/.test(child.id) ? 'release' : 'separation' }
    }).concat(study.entities.flatMap((e) => (e.kind === 'track' && e.marks ? e.marks.map((m) => ({ id: `${e.id}-${m.kind}`, time: m.time, position: m.position, altitude: m.altitude, kind: m.kind as string })) : [])))
  }, [study])
  // The WebGL layer draws large studies and any study whose tracks leave the surface, which GeoJSON cannot.
  const glTracks = useMemo(() => study.entities.filter((e) => e.kind === 'track').length > GL_TRACK_THRESHOLD || study.entities.some((e) => e.kind === 'track' && e.track.elevated), [study])
  const selected = study.entities.find((e) => e.id === selectedId) ?? null

  useEffect(() => {
    if (!container.current) return
    const map = createBaseMap(container.current, { center: study.view.center, zoom: study.view.zoom })
    mapRef.current = map
    if (import.meta.env.DEV) Object.assign(window, { __grid84Map: map })
    const labels = markers.current
    map.on('load', () => {
      terrainSync.current = installTerrainSync(map)
      installEvidenceLayers(map)
      // Tracks go beneath the effect areas so the plumes and rings, which are the result, read over them; the flashes go on top.
      const layer = new TrackLayer('ev-tracks-gl')
      layer.setFade({ enabled: trailsRef.current === 'fade' })
      if (glTracks) layer.setScene(prepareTracks(trackSpecs(study)))
      else setSourceData(map, SOURCES.paths, statics.paths)
      addLastingLayer(map, layer, 'ev-areas-fill')
      trackLayer.current = layer
      const flashes = new TrackLayer('ev-flash-gl')
      addLastingLayer(map, flashes, 'ev-vehicles-glow')
      flashLayer.current = flashes
      // Outlines the study carries, such as a target's boundary, under the effects.
      if (study.overlays && study.overlays.length > 0) {
        map.addSource('ev-overlays', { type: 'geojson', data: { type: 'FeatureCollection', features: study.overlays.flatMap((o) => o.rings.map((ring) => ({ type: 'Feature' as const, geometry: { type: 'Polygon' as const, coordinates: [ring.map((p) => [p[0], p[1]])] }, properties: { id: o.id, name: o.name } }))) } })
        ensureAlarmHatch(map)
        map.addLayer({ id: 'ev-overlays-fill', type: 'fill', source: 'ev-overlays', paint: { 'fill-pattern': ALARM_HATCH, 'fill-opacity': 0.22 } }, 'ev-areas-fill')
        map.addLayer({ id: 'ev-overlays-line', type: 'line', source: 'ev-overlays', paint: { 'line-color': '#ff8a1f', 'line-width': 1.6, 'line-opacity': 0.9 } }, 'ev-areas-fill')
        map.addLayer({ id: 'ev-overlays-line-dark', type: 'line', source: 'ev-overlays', paint: { 'line-color': '#0a0602', 'line-width': 1.6, 'line-dasharray': [2, 2], 'line-opacity': 0.85 } }, 'ev-areas-fill')
      }
      // The focus of a selection: the other targets of the same missile or launch point, ringed, and the bus separation point.
      map.addSource('ev-focus', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
      // Separation and release points on the trails, small and permanent once passed.
      map.addSource('ev-separations', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
      // A separation point belongs to the trail it sits on, so it fades with it:
      // the same hold and span the track layer uses, driven by the mark's own age.
      const markFade = ['interpolate', ['linear'], ['get', 'age'], 0, 1, TRAIL_HOLD_SECONDS, 1, TRAIL_HOLD_SECONDS + TRAIL_FADE_SECONDS, 0] as unknown as ExpressionSpecification
      map.addLayer({ id: 'ev-separations', type: 'circle', source: 'ev-separations', paint: { 'circle-radius': ['case', ['==', ['get', 'kind'], 'burnout'], 2, 2.4], 'circle-color': ['case', ['==', ['get', 'kind'], 'burnout'], 'rgba(255, 190, 90, 0.95)', 'rgba(232, 251, 255, 0.95)'], 'circle-opacity': markFade, 'circle-stroke-color': ['case', ['==', ['get', 'kind'], 'burnout'], 'rgba(255, 160, 60, 0.5)', 'rgba(141, 250, 255, 0.55)'], 'circle-stroke-width': 1.5, 'circle-stroke-opacity': markFade } })
      map.addLayer({ id: 'ev-focus-targets', type: 'circle', source: 'ev-focus', filter: ['==', ['get', 'role'], 'target'], paint: { 'circle-radius': 9, 'circle-color': 'rgba(0, 0, 0, 0)', 'circle-stroke-color': 'rgba(141, 250, 255, 0.55)', 'circle-stroke-width': 1 } })
      map.addLayer({ id: 'ev-focus-separation', type: 'circle', source: 'ev-focus', filter: ['==', ['get', 'role'], 'separation'], paint: { 'circle-radius': 4, 'circle-color': 'rgba(141, 250, 255, 0.9)', 'circle-stroke-color': 'rgba(141, 250, 255, 0.4)', 'circle-stroke-width': 4 } })
      setSourceData(map, SOURCES.sites, statics.sites)
      for (const e of study.entities) {
        if (e.label === false) continue
        const position = e.kind === 'site' ? e.position : e.kind === 'effect' ? e.center : null
        if (!position) continue
        const anchor = e.kind === 'site' ? (e.labelAnchor ?? 'left') : 'left'
        const marker = new Marker({ element: labelElement(e, setSelectedId), anchor, offset: labelOffset(anchor) }).setLngLat([position[0], position[1]])
        if (e.kind === 'site' && e.appearsAt === undefined) marker.addTo(map)
        markers.current.set(e.id, marker)
      }
      for (const e of study.entities) {
        if (e.kind !== 'track' || e.label === false) continue
        const anchor = e.labelAnchor ?? 'left'
        const marker = new Marker({ element: labelElement(e, setSelectedId), anchor, offset: labelOffset(anchor) })
        markers.current.set(e.id, marker)
      }
      setReady(true)
    })
    map.on('click', (event) => {
      const hits = map.queryRenderedFeatures(event.point, { layers: ['ev-flashes'] })
      const id = hits[0]?.properties?.id
      setSelectedId(typeof id === 'string' ? id : null)
    })
    return () => {
      labels.forEach((m) => m.remove())
      labels.clear()
      map.remove()
      mapRef.current = null
      trackLayer.current = null
      flashLayer.current = null
      setReady(false)
    }
  }, [study, statics, glTracks])

  // Population grid for outcome calculation, loaded once per study in a worker.
  useEffect(() => {
    if (!study.populationGrid) return
    let service: ExposureService | null = null
    let cancelled = false
    resolveGridBase(study.populationGrid)
      .then((base) => {
        if (cancelled) return
        service = new ExposureService(base, study.exposureWorkers ?? 1)
        exposureService.current = service
        if (import.meta.env.DEV) Object.assign(window, { __grid84Exposure: service })
        return service.load()
      })
      .then((summary) => {
        if (summary && exposureService.current === service) setGridName(`${summary.source.name} ${summary.source.year} · ${summary.source.licence}`)
      })
      .catch((error) => {
        // A destroyed service rejects its load; only clear the ref if it is still ours.
        if (service && exposureService.current !== service) return
        console.warn('population grid unavailable', error)
        exposureService.current = null
      })
    return () => {
      cancelled = true
      service?.destroy()
      exposureService.current = null
    }
  }, [study])

  useEffect(() => {
    if (!ready) return
    let frame = 0
    let last = performance.now()
    let lastSources = 0
    let lastPanel = 0
    let lastFlashes = 0
    let lastUnion = 0
    let flashesKey = ''
    let appearedKey = ''
    let separationsKey = ''
    let lastSeparations = 0
    let padKey = ''
    let lastPad = 0
    let countAfter = 0
    let appearedRings: EvidenceFeature[] = []
    let ringsKey = ''
    const perf = { ticks: 0, updateMs: 0, maxUpdateMs: 0, renderer: glTracks ? 'webgl' : 'geojson' }
    if (import.meta.env.DEV) Object.assign(window, { __grid84Perf: perf })
    const tick = (now: number) => {
      // Hold the study while the map has no graphics context: nothing could be drawn, and source updates would be lost.
      if (mapRef.current && contextLost(mapRef.current)) {
        last = now
        frame = requestAnimationFrame(tick)
        return
      }
      // Slow frames must not slow the study clock: allow up to a second of wall time per frame.
      const dt = Math.min(1, (now - last) / 1_000)
      last = now
      const previous = clockRef.current
      const next = advance(previous, dt, boundsRef.current)
      const changed = next !== previous
      clockRef.current = next
      const map = mapRef.current
      if (map && changed) {
        // Camera moves fire when the running clock crosses their event; scrubbing does not fly.
        if (loopRef.current) {
          // The loop drifts round the Earth and moves only for the cameras a study wrote.
          for (const event of study.events) {
            if (event.camera && previous.time < event.time && next.time >= event.time) flyCamera(map, event.camera)
          }
        } else {
          const at = stepAt(stepsRef.current, next.time)
          if (at >= 0 && at > stepAt(stepsRef.current, previous.time)) followStep(at)
        }
      }
      // Cheap when unchanged; keeps terrain honest even if MapLibre never reports the fly-to ending.
      if (map) terrainSync.current?.()
      // The map's own padding is the space the panels leave clear, so that a
      // camera asked to centre on the target centres it where the target can
      // actually be seen. Without this the target sits in the middle of the
      // canvas and the log, which grows as the study runs, stands over it.
      // Recomputed a couple of times a second, and only written when it moves.
      // Not during a flight: writing the padding is a jump, and a jump stops the camera where it is.
      if (map && now - lastPad > 400 && !map.isMoving()) {
        lastPad = now
        const pad = fitPadding(map)
        const k = `${pad.top}:${pad.bottom}:${pad.left}:${pad.right}`
        if (k !== padKey) {
          padKey = k
          map.setPadding(pad)
        }
      }
      // Labels on tracks that leave the surface are lifted to the vehicle's height every frame, since the camera may move without the clock.
      const layer = trackLayer.current
      if (map && layer) {
        for (const e of study.entities) {
          if (e.kind !== 'track' || !e.track.elevated) continue
          const marker = markers.current.get(e.id)
          if (!marker || !marker.getElement().isConnected) continue
          const p = e.track.positionAt(next.time)
          if (!p) continue
          const base = labelOffset(e.labelAnchor ?? 'left')
          const lift = layer.screenOffset(p[0], p[1], e.track.altitudeAt(next.time))
          marker.setOffset(lift ? [base[0] + lift[0], base[1] + lift[1]] : base)
        }
      }
      // Separation and release points appear on the trails as the clock passes them.
      // Rewritten at the same fifteen times a second as the other sources: a
      // lifted mark follows the camera, and a large study has thousands.
      if (map && buses.length > 0 && now - lastSeparations > 66) {
        lastSeparations = now
        const due = buses.filter((b) => next.time >= b.time)
        const fading = trailsRef.current === 'fade'
        // A circle layer is anchored to the surface, so a mark on an
        // elevated trail would sit on the ground below the point it marks —
        // burnout is two hundred kilometres up. The fix is to draw it at
        // the surface position that *projects to the same pixel* as the
        // elevated one: lift by the layer's own screen offset, then
        // unproject. That has to be redone whenever the camera moves, so
        // while any trail is elevated the source is rewritten every pass
        // and the key carries the view.
        const lifted = layer !== null && study.entities.some((e) => e.kind === 'track' && e.track.elevated)
        const at = (b: (typeof due)[number]): [number, number] => {
          if (!lifted || !layer || !b.altitude) return [b.position[0], b.position[1]]
          const off = layer.screenOffset(b.position[0], b.position[1], b.altitude)
          if (!off) return [b.position[0], b.position[1]]
          const ground = map.project([b.position[0], b.position[1]])
          const p = map.unproject([ground.x + off[0], ground.y + off[1]])
          return [p.lng, p.lat]
        }
        const c = map.getCenter()
        const view = lifted ? `${c.lng.toFixed(3)}:${c.lat.toFixed(3)}:${map.getZoom().toFixed(2)}:${map.getPitch().toFixed(1)}:${map.getBearing().toFixed(1)}` : ''
        // While the trails fade, the marks have to be rewritten as they age; while they do not, only their number changes.
        const key = `${fading ? `${due.length}:${Math.round(next.time / 20)}` : String(due.length)}:${view}`
        if (key !== separationsKey) {
          separationsKey = key
          setSourceData(map, 'ev-separations', due.map((b) => ({ type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: at(b) }, properties: { evidence: 'modelled' as const, id: `${b.id}-${b.kind}`, kind: b.kind, age: fading ? Math.max(0, next.time - b.time) : 0 } })))
        }
      }
      // Map sources are rewritten at most about fifteen times a second; the readout about ten.
      const refreshSources = !primed.current || now - lastSources > 66
      let updated = false
      const updateStart = performance.now()
      // The clock has gone back behind something already counted. The dead of a
      // detonation that has not happened yet are not shown: the count is thrown
      // away and taken again from here, once the clock stops going back.
      if (next.time < countedTo.current - 0.5) {
        clearCount()
        countAfter = now + 300
      }
      const counting = now >= countAfter
      if (map && (changed || !primed.current) && refreshSources) {
        primed.current = counting
        lastSources = now
        updated = true
        const timed = timedFeatures(study, next.time, burstRef.current, selectedRef.current, !glTracks)
        if (glTracks) {
          trackLayer.current?.setTime(next.time)
        } else {
          setSourceData(map, SOURCES.vehicles, timed.vehicles)
          setSourceData(map, SOURCES.paths, [...statics.paths, ...timed.paths])
        }
        // Rings and areas only change with selection, burst mode or a spreading plume; flashes age slowly.
        const nextRingsKey = `${timed.rings.length}:${timed.areas.length}:${selectedRef.current}:${burstRef.current}:${timed.animated ? Math.floor(now / 500) : ''}`
        if (nextRingsKey !== ringsKey) {
          ringsKey = nextRingsKey
          setSourceData(map, SOURCES.rings, [...statics.rings, ...timed.rings, ...appearedRings])
          setSourceData(map, SOURCES.areas, timed.areas)
        }
        const nextFlashesKey = `${timed.flashes.length}:${selectedRef.current}`
        if (nextFlashesKey !== flashesKey || now - lastFlashes > 500) {
          flashesKey = nextFlashesKey
          lastFlashes = now
          setSourceData(map, SOURCES.flashes, timed.flashes)
        }
        // Sites that come into existence during the study: the source and the label follow the clock, and a flash marks the moment.
        const appearing = study.entities.filter((e): e is Extract<Entity, { kind: 'site' }> => e.kind === 'site' && e.appearsAt !== undefined)
        if (appearing.length > 0) {
          const due = appearing.filter((e) => next.time >= (e.appearsAt as number) && (e.vanishesAt === undefined || next.time < e.vanishesAt))
          const key = due.map((e) => e.id).join(',')
          if (key !== appearedKey) {
            appearedKey = key
            setSourceData(map, SOURCES.sites, [...statics.sites, ...due.map((e) => ({ type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: [e.position[0], e.position[1]] }, properties: { evidence: e.evidence, id: e.id } }))])
            appearedRings = due.filter((e) => e.uncertaintyMetres).map((e) => ({ type: 'Feature' as const, geometry: { type: 'LineString' as const, coordinates: geodesicCircle(e.position, e.uncertaintyMetres as number).map((p) => [p[0], p[1]]) }, properties: { evidence: (e.evidence === 'withheld' ? 'withheld' : 'inferred') as 'withheld' | 'inferred', id: `${e.id}-ring` } }))
            // A ring that encloses ground worth filling: the boost-phase reach, hatched.
            setSourceData(map, 'ev-reach', due.filter((e) => e.ringFill === 'hatch' && e.uncertaintyMetres).map((e) => ({ type: 'Feature' as const, geometry: { type: 'Polygon' as const, coordinates: [geodesicCircle(e.position, e.uncertaintyMetres as number).map((p) => [p[0], p[1]])] }, properties: { evidence: 'modelled' as const, id: `${e.id}-reach` } })))
            ringsKey = ''
          }
          for (const e of appearing) {
            const at = e.appearsAt as number
            const isDue = next.time >= at && (e.vanishesAt === undefined || next.time < e.vanishesAt)
            const marker = markers.current.get(e.id)
            if (marker) {
              if (isDue && !marker.getElement().isConnected) marker.addTo(map)
              else if (!isDue && marker.getElement().isConnected) marker.remove()
            }
            if (changed && previous.time < at && next.time >= at && previous.playing) {
              flashLayer.current?.flash(e.position[0], e.position[1], 22)
              // An aim point is chosen, not merely present, so it gets the
              // mark that says so: four brackets closing on the spot and a
              // ring collapsing into it. It removes itself when the animation
              // ends, and leaves nothing behind but the label and the CEP ring.
              if (/^aim-/.test(e.id)) reticle(map, e.position)
            }
          }
        }
        for (const e of study.entities) {
          const marker = markers.current.get(e.id)
          if (e.kind === 'track') {
            if (!marker) continue
            const p = e.track.positionAt(next.time)
            if (p) {
              marker.setLngLat([p[0], p[1]])
              if (!marker.getElement().isConnected) marker.addTo(map)
            } else if (marker.getElement().isConnected) marker.remove()
          } else if (e.kind === 'effect') {
            const due = next.time >= e.time
            // A radial flash when the running clock crosses the detonation; scrubbing does not flash.
            if (changed && previous.time < e.time && next.time >= e.time && previous.playing) {
              flashLayer.current?.flash(e.center[0], e.center[1], 40 + 24 * Math.log10(Math.max(1, e.effects.yieldKt)))
              // A study drawing its rings gets the moment drawn too. A study
              // laying down thousands does not, because it would be a
              // thousand elements and the marks are its language there.
              if (!e.compact && map) detonationBurst(map, e.center, e.effects.yieldKt)
            }
            if (marker) {
              if (due && !marker.getElement().isConnected) marker.addTo(map)
              else if (!due && marker.getElement().isConnected) marker.remove()
            }
            const service = exposureService.current
            if (due && counting && service && service.grid && !computed.current.has(e.id)) {
              computed.current.add(e.id)
              countedTo.current = Math.max(countedTo.current, e.time)
              const epoch = countEpoch.current
              const yieldKt = e.effects.yieldKt
              const mode = modeOf(e, burstRef.current)
              const rings = [...OTA_BANDS.map((b) => ({ key: b.key, radius: radiusForPsi(yieldKt, b.minPsi, mode) })), { key: 'fire', radius: thirdDegreeBurnRadiusMetres(yieldKt) }]
              const gridName = `${service.grid.source.name} · ${service.grid.source.year}`
              unionQueue.current[e.side ?? 'attacker'].push({ center: e.center, bandRadii: OTA_BANDS.map((b) => radiusForPsi(yieldKt, b.minPsi, mode)), fireRadius: thirdDegreeBurnRadiusMetres(yieldKt) })
              service
                .exposure({ center: e.center, rings, subsamples: 4 })
                .then((result) => {
                  if (epoch !== countEpoch.current) return
                  const bands = applyBands(bandPopulations(result.within))
                  setOutcomes((prev) => ({ ...prev, [e.id]: { ...outcome(bands, result.within.fire ?? 0), grid: gridName } }))
                })
                .catch((error) => {
                  console.warn('exposure failed', error)
                  if (epoch === countEpoch.current) computed.current.delete(e.id)
                })
            }
            // The fallout count is carried forward as the dose accumulates: the plume reaches further and the people
            // under the near contours have taken more, so the figure grows through the study rather than arriving whole.
            // Stages while the study runs; at its end the count is carried out to a month, which the readout labels.
            const atEnd = next.time >= bounds.end - 1
            const stageHours = e.fallout ? (atEnd ? STAY_HOURS : FALLOUT_STAGES.filter((hrs) => hrs <= Math.min((next.time - e.time) / 3_600, e.fallout!.untilHours)).pop()) : undefined
            if (counting && burstRef.current === 'surface' && e.fallout && service && service.grid && stageHours !== undefined && stageHours > (falloutStage.current.get(e.id) ?? 0)) {
              const first = !falloutStage.current.has(e.id)
              falloutStage.current.set(e.id, stageHours)
              countedTo.current = Math.max(countedTo.current, atEnd ? bounds.end : e.time + stageHours * 3_600)
              const epoch = countEpoch.current
              falloutComputed.current.add(e.id)
              const f = e.fallout
              const contours = plume({ center: e.center, yieldKt: e.effects.yieldKt, fissionFraction: f.fissionFraction, windMph: f.windMph, downwindBearingDeg: f.downwindBearingDeg, untilHours: stageHours, shearDeg: f.shearDeg, terrainFactor: f.terrainFactor, reachedHours: stageHours })
              const gridName = `${service.grid.source.name} · ${service.grid.source.year}`
              const plumeSide = e.side ?? 'attacker'
              // The union keeps the worst dose each person has taken, so re-adding a plume at a later hour raises it rather than counting it twice.
              if (first) unionPlumes.current[plumeSide] += 1
              service
                .unionPlumes(plumeSide, e.id, contours.map((c) => ({ ring: c.ring, doseMidRads: c.doseMidRads })), BAND_FRACTIONS)
                .then((totals) => {
                  if (epoch !== countEpoch.current) return
                  setUnions((prev) => ({ ...prev, [plumeSide]: { totals, detonations: unionCount.current[plumeSide], plumes: unionPlumes.current[plumeSide] } }))
                })
                .catch((error) => console.warn('plume union failed', error))
              service
                .polygons(contours.map((c) => ({ key: c.key, ring: c.ring })))
                .then((r) => {
                  if (epoch !== countEpoch.current) return
                  let dead = 0
                  for (let i = 0; i < contours.length; i += 1) {
                    const inner = i > 0 ? (r.within[contours[i - 1].key] ?? 0) : 0
                    const band = Math.max(0, (r.within[contours[i].key] ?? 0) - inner)
                    dead += band * acuteMortality(contours[i].doseMidRads)
                  }
                  setFalloutOutcomes((prev) => ({ ...prev, [e.id]: { under1: r.within[contours[contours.length - 1].key] ?? 0, dead, grid: gridName, hours: stageHours } }))
                })
                .catch((error) => {
                  console.warn('fallout exposure failed', error)
                  if (epoch !== countEpoch.current) return
                  falloutComputed.current.delete(e.id)
                  falloutStage.current.delete(e.id)
                })
            }
          }
        }
      }
      if (updated && import.meta.env.DEV) {
        // Dev-only counters for the main-thread cost of a source update, readable as window.__grid84Perf.
        const ms = performance.now() - updateStart
        perf.ticks += 1
        perf.updateMs += ms
        perf.maxUpdateMs = Math.max(perf.maxUpdateMs, ms)
      }
      // Each side's union takes the new detonations in batches, so a person under several is counted once.
      const unionService = exposureService.current
      if (unionService && unionService.grid) {
        for (const side of ['attacker', 'defender'] as const) {
          const queue = unionQueue.current[side]
          if (!queue.length || unionBusy.current[side] || (now - lastUnion < 1_500 && next.playing)) continue
          lastUnion = now
          const batch = queue.splice(0, queue.length)
          unionBusy.current[side] = true
          unionCount.current[side] += batch.length
          const detonations = unionCount.current[side]
          const epoch = countEpoch.current
          unionService
            .union(side, batch, BAND_FRACTIONS)
            .then((totals) => {
              if (epoch !== countEpoch.current) return
              setUnions((prev) => ({ ...prev, [side]: { totals, detonations, plumes: unionPlumes.current[side] } }))
            })
            .catch((error) => console.warn('union failed', error))
            .finally(() => {
              if (epoch === countEpoch.current) unionBusy.current[side] = false
            })
        }
      }
      // The loop's camera: a slow drift of longitude whenever no flight is under way.
      const orbitMap = mapRef.current
      if (loopRef.current && orbitMap && !orbitMap.isMoving()) {
        const c = orbitMap.getCenter()
        orbitMap.jumpTo({ center: [c.lng + 0.025, c.lat] })
      }
      if (changed && (now - lastPanel > 100 || !next.playing)) {
        lastPanel = now
        setClock(next)
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [ready, study, statics, glTracks, buses, bounds.end, followStep])

  const setClockState = (patch: Partial<ClockState>) => {
    clockRef.current = { ...clockRef.current, ...patch }
    primed.current = false
    setClock(clockRef.current)
  }

  // The loop is told when the clock has reached the end and every detonation has been summed, or after a grace period if the sums cannot finish.
  useEffect(() => {
    const l = loopRef.current
    if (!l || finished.current || clock.playing || clock.time < bounds.end - 1) return
    const sideResult = (side: 'attacker' | 'defender'): LoopSide => {
      const s = side === 'attacker' ? sums.attacker : sums.defender
      const u = unions[side]
      const name = side === 'attacker' ? (study.sides?.attacker.name ?? 'Attacker') : (study.sides?.defender.name ?? 'Defender')
      if (u && u.detonations >= s.total && s.total > 0) return { name, detonations: s.total, dead: u.totals.underPlume > 0 ? u.totals.combinedDead : u.totals.fireDead, injured: u.totals.blastInjured, method: 'union' }
      if (s.computed > 0) return { name, detonations: s.total, dead: s.fireDead, injured: s.blastInjured, method: 'summed' }
      return { name, detonations: s.total, dead: null, injured: null, method: 'none' }
    }
    const complete = (['attacker', 'defender'] as const).every((side) => {
      const s = side === 'attacker' ? sums.attacker : sums.defender
      return s.total === 0 || (unions[side]?.detonations ?? 0) >= s.total
    })
    const report = () => {
      if (finished.current) return
      finished.current = true
      l.onFinished({ attacker: sideResult('attacker'), defender: sideResult('defender') })
    }
    if (complete) {
      report()
      return
    }
    const grace = window.setTimeout(report, 20_000)
    return () => window.clearTimeout(grace)
  }, [clock.playing, clock.time, bounds.end, sums, unions, study])

  const rewind = () => {
    setClockState({ time: openingTime, playing: false })
    clearCount()
    terrainSync.current?.(false)
    cameraStep.current = 0
    if (mapRef.current) flyCamera(mapRef.current, { center: study.view.center, zoom: study.view.zoom }, 2_000)
  }

  /** Dragging stops the clock and takes the camera to whatever it is passing. */
  const scrub = (time: number) => {
    setClockState({ time, playing: false })
    followStep(stepAt(steps, time), 900)
  }

  /** Stepping lands on an event, camera and all; a running clock runs on from there. */
  const step = (direction: 1 | -1) => {
    const to = stepFrom(steps, clockRef.current.time, direction)
    if (to === null) return
    const { time } = steps[to]
    setClockState({ time })
    followStep(to, undefined, true)
    if (!steps[to].detonation) return
    const due = study.entities.filter((e): e is Extract<Entity, { kind: 'effect' }> => e.kind === 'effect' && Math.abs(e.time - time) <= 2)
    for (const e of due.slice(0, MAX_STEP_FLASHES)) {
      flashLayer.current?.flash(e.center[0], e.center[1], 40 + 24 * Math.log10(Math.max(1, e.effects.yieldKt)))
      if (!e.compact && mapRef.current) detonationBurst(mapRef.current, e.center, e.effects.yieldKt)
    }
  }

  // Per-target outcome lines only for small studies; a large one reports through the aggregate panel.
  const outcomeEvents = study.entities.flatMap((e) => {
    if (e.kind !== 'effect' || effectCount > 20) return []
    const o = outcomes[e.id]
    if (!o) return []
    return [
      { time: e.time + 2, text: `OUTCOME · ${e.name.toUpperCase()} · BLAST ONLY (1961 METHOD): ${fmt(o.blast.fatal)} DEAD · ${fmt(o.blast.injured)} INJURED (MODELLED)`, entityId: e.id },
      { time: e.time + 3, text: `OUTCOME · ${e.name.toUpperCase()} · WITH MASS FIRE (POSTOL BOUND): ${fmt(o.fire.fatal)} DEAD (MODELLED)`, entityId: e.id },
    ]
  })
  const falloutEvents = study.entities.flatMap((e) => {
    if (e.kind !== 'effect' || !e.fallout || burst !== 'surface') return []
    const f = e.fallout
    const lines = [{ time: e.time + 4, text: `FALLOUT · CONTACT SURFACE BURST · PLUME UNDER ${Math.round(f.windMph)} MPH WIND TOWARDS ${String(Math.round(f.downwindBearingDeg) % 360).padStart(3, '0')}° · FISSION ${Math.round(f.fissionFraction * 100)}% (ASSUMED)`, entityId: e.id }]
    const o = falloutOutcomes[e.id]
    if (o) lines.push({ time: e.time + f.untilHours * 3_600, text: `OUTCOME · FALLOUT TO H+${f.untilHours} H · ${fmt(o.under1)} UNDER 1 RAD/HR · ${fmt(o.dead)} ACUTE DEATHS, NO SHELTER (INFERRED)`, entityId: e.id })
    return lines
  })
  const log = [...study.events, ...outcomeEvents, ...falloutEvents].filter((e) => e.time <= clock.time).sort((a, b) => b.time - a.time)
  const hasSurfaceOption = study.entities.some((e) => e.kind === 'effect' && e.fallout)
  const switchBurst = (mode: Burst) => {
    burstRef.current = mode
    setBurst(mode)
    rewind()
  }

  return (
    <div className="study">
      <div ref={container} className="atlas-map" aria-label={`${study.title} globe`} />
      <div className="atlas-vignette" aria-hidden="true" />
      <div className={`study-hud${loop ? ' study-hud--loop' : ''}`}>
        <header className="hud-brand study-brand">
          <span>SurfaceStudies · Terminal Atlas</span>
          <strong>{study.title}</strong>
          <span>{study.subtitle}</span>
        </header>

        <section className={`clock${fold.folded ? ' is-folded' : ''}`} aria-label="Study clock">
          <div className="clock-time">{formatStudyTime(clock.time)}</div>
          <div className="clock-controls">
            {/* While the clock is stopped this is the thing to press, and it says so. */}
            <button type="button" className={clock.playing ? 'is-active' : 'is-primed'} onClick={() => setClockState({ playing: !clock.playing })}>
              {clock.playing ? 'HOLD' : 'RUN'}
            </button>
            {/* A study may open at a rate of its own, such as the atlas strike at twenty; it gets a button of its own so the running rate is always lit. */}
            {(RATES.includes(clock.rate) ? RATES : [...RATES, clock.rate].sort((a, b) => a - b)).map((rate) => (
              <button key={rate} type="button" className={`clock-rate${clock.rate === rate ? ' is-active' : ''}`} onClick={() => setClockState({ rate })}>
                {rate}×
              </button>
            ))}
            <button
              type="button"
              className="clock-reset"
              onClick={rewind}
            >
              RESET
            </button>
            {/* On a phone the rates fold away with the rest, so there is always something behind this there. */}
            <button type="button" className={`panel-fold-toggle${fold.folded ? '' : ' is-active'}${glTracks || hasSurfaceOption || study.variants ? '' : ' is-phone-only'}`} aria-expanded={!fold.folded} onClick={fold.toggle}>
              {fold.label}
            </button>
          </div>
          <div className={`panel-fold${fold.folded ? ' is-folded' : ''}`}>
          {(glTracks || hasSurfaceOption) && (
            <div className="clock-controls clock-controls--toggles">
              {glTracks && (
                <span className="clock-group">
                  <span className="clock-label">Trails</span>
                  {(['fade', 'keep'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={trails === mode ? 'is-active' : ''}
                      title={mode === 'fade' ? 'Flown paths hold for five minutes of study time, then fade over twenty-five to a trace' : 'Flown paths stay at full strength'}
                      onClick={() => {
                        setTrails(mode)
                        trailsRef.current = mode
                        trackLayer.current?.setFade({ enabled: mode === 'fade' })
                      }}
                    >
                      {mode}
                    </button>
                  ))}
                </span>
              )}
              {hasSurfaceOption && (
                <span className="clock-group">
                  <span className="clock-label">Burst</span>
                  {(['air', 'surface'] as Burst[]).map((mode) => (
                    <button key={mode} type="button" className={burst === mode ? 'is-active' : ''} onClick={() => switchBurst(mode)}>
                      {mode}
                    </button>
                  ))}
                </span>
              )}
            </div>
          )}
          {study.variants && (
            <div className="clock-controls clock-controls--variants" role="group" aria-label={study.variants.label}>
              <span className="clock-label">{study.variants.label}</span>
              {study.variants.items.map((item) => (
                <a key={item.id} href={item.href} className={item.id === study.variants!.current ? 'is-active' : ''} aria-current={item.id === study.variants!.current ? 'page' : undefined}>
                  {item.label}
                </a>
              ))}
            </div>
          )}
          </div>
          <Timeline steps={steps} bounds={bounds} time={clock.time} onScrub={scrub} onStep={step} />
        </section>

        {/* On a phone these become one bottom sheet so the map keeps the middle of the screen; on a wide screen the wrapper is not a box at all and the grid places each panel itself. */}
        <ReadingSheet id="study">
        <section className="log" aria-label="Event log" aria-live="polite">
          <h2>Log</h2>
          {log.length === 0 && <p className="log-empty">Nothing yet. Run the clock.</p>}
          <ol>
            {log.map((e, i) => (
              <li key={`${e.time}-${e.text}`} className={i === 0 ? 'is-latest' : ''}>
                <time>{formatStudyTime(e.time)}</time>
                <button type="button" onClick={() => e.entityId && setSelectedId(e.entityId)} disabled={!e.entityId}>
                  {e.text}
                </button>
              </li>
            ))}
          </ol>
        </section>

        <ProvenancePanel study={study} selected={selected} missile={missile} launch={launch} burst={burst} outcomes={outcomes} falloutOutcomes={falloutOutcomes} onSelect={setSelectedId} />

        <OutcomePanel study={study} effectCount={effectCount} aggregate={aggregate} defence={defence} unions={unions} gridName={gridName} falloutHorizon={falloutHorizon} />

        <section className="omissions" aria-label="Not computed">
          <h2>Not represented</h2>
          <ul>
            {study.omissions.map((o) => (
              <li key={o}>{o}</li>
            ))}
            {burst === 'air' && effectCount > 0 && (
              <li>
                No fallout is drawn, and that is not the same as none existing. At the height that maximises the blast area the fireball never reaches the ground, so there is no soil for the fission products to condense onto and no plume within hours; the same activity instead forms particles small enough to stay aloft for weeks or years and comes down worldwide, much decayed and much diluted. This engine counts the local plume of a surface burst and does not count the delayed global fallout of an air burst, which is real and is nobody's local dose
              </li>
            )}
            {burst === 'surface' && (
              <>
                <li>
                  Nobody moves. The dose accumulates from arrival over the population where the grid has it. For an attack of this size that is close to the case, and it is what the governments themselves assumed: British policy was to stay at home, and American crisis relocation needed several days of warning it did not expect to get
                </li>
                <li>
                  The count stops at the acute deaths and the latent cancers. Everything between them is omitted: the injured who die because there is no hospital, the people who die of the winter without heat or water, the crops that fail, the famine that the atmospheric work of the last decade puts far above every prompt effect combined. Those are the deaths the studies of consequence are about, and this engine does not model them
                </li>
                <li>
                  Nobody shelters either, and that is a bound rather than a case. The dose is taken in the open, at a protection factor of one; a ground-floor inner room is worth about five and a basement twenty, so a sheltered population takes a fraction of this. It is the largest single uncertainty in any fallout figure, and the reason official and academic estimates of the same attack differ by millions. <a href="#/lab/fallout">The fallout lab</a> has the factor as a control
                </li>
              </>
            )}
          </ul>
          {study.links && study.links.length > 0 && (
            <>
              <h2>Further reading</h2>
              <ul className="study-links">
                {study.links.map((l) => (
                  <li key={l.href}>
                    <a href={l.href}>{l.label}</a>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
        </ReadingSheet>

        <EvidenceLegend />
      </div>
    </div>
  )
}
