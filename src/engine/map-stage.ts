import { Marker, type ExpressionSpecification, type Map as MapLibreMap } from 'maplibre-gl'
import type { LngLat } from '../geo/geodesy.ts'
import { geodesicCircle } from '../geo/shapes.ts'
import { createBaseMap, installTerrainSync } from '../map/base.ts'
import { addLastingLayer, contextLost } from '../map/context-loss.ts'
import { installEvidenceLayers, setSourceData, SOURCES, type EvidenceFeature } from '../map/evidence-layers.ts'
import { ALARM_HATCH, ensureAlarmHatch } from '../map/hatch.ts'
import { TrackLayer, TRAIL_FADE_SECONDS, TRAIL_HOLD_SECONDS } from '../map/track-layer.ts'
import { prepareTracks } from '../map/track-scene.ts'
import { launchedFrom, missileOf } from '../studies/missile.ts'
import type { CameraMove, EffectEntity, Entity, LabelAnchor, Study } from '../studies/study.ts'
import { flyCamera, flyToStep, type Padding } from './camera.ts'
import { formatStudyTime } from './clock.ts'
import { drawsTracksInGl, separationsOf, staticFeatures, timedFeatures, trackSpecs } from './features.ts'
import type { Picture, Stage, StageEvents, Trails } from './player.ts'
import type { StepCamera } from './timeline.ts'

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

/**
 * The map a study is played on. It draws what the player tells it to and
 * reports what is touched; it keeps no time and counts nobody. The interface
 * over it is known only by how much of the map it covers.
 */
export class MapStage implements Stage {
  readonly renderer: 'webgl' | 'geojson'
  private readonly map: MapLibreMap
  private readonly markers = new Map<string, Marker>()
  private readonly statics: ReturnType<typeof staticFeatures>
  private readonly separations: ReturnType<typeof separationsOf>
  private readonly glTracks: boolean
  private terrainSync: ((force?: boolean) => void) | null = null
  private tracks: TrackLayer | null = null
  private flashes: TrackLayer | null = null
  private focusMarker: Marker | null = null
  private trails: Trails = 'fade'
  private lastPad = 0
  private padKey = ''
  private lastSeparations = 0
  private separationsKey = ''
  private lastFlashes = 0
  private flashesKey = ''
  private ringsKey = ''
  private appearedKey = ''
  private appearedRings: EvidenceFeature[] = []

  constructor(container: HTMLElement, private readonly study: Study, private readonly covered: (width: number, height: number) => Padding, events: StageEvents) {
    this.statics = staticFeatures(study)
    this.separations = separationsOf(study)
    this.glTracks = drawsTracksInGl(study)
    this.renderer = this.glTracks ? 'webgl' : 'geojson'
    const map = createBaseMap(container, { center: study.view.center, zoom: study.view.zoom })
    this.map = map
    if (import.meta.env.DEV) Object.assign(window, { __grid84Map: map })
    map.on('load', () => {
      this.install(events)
      events.onReady()
    })
    map.on('click', (event) => {
      const hits = map.queryRenderedFeatures(event.point, { layers: ['ev-flashes'] })
      const id = hits[0]?.properties?.id
      events.onSelect(typeof id === 'string' ? id : null)
    })
  }

  private install(events: StageEvents): void {
    const map = this.map
    this.terrainSync = installTerrainSync(map)
    installEvidenceLayers(map)
    // Tracks go beneath the effect areas so the plumes and rings, which are the result, read over them; the flashes go on top.
    const layer = new TrackLayer('ev-tracks-gl')
    layer.setFade({ enabled: this.trails === 'fade' })
    if (this.glTracks) layer.setScene(prepareTracks(trackSpecs(this.study)))
    else setSourceData(map, SOURCES.paths, this.statics.paths)
    addLastingLayer(map, layer, 'ev-areas-fill')
    this.tracks = layer
    const flashes = new TrackLayer('ev-flash-gl')
    addLastingLayer(map, flashes, 'ev-vehicles-glow')
    this.flashes = flashes
    // Outlines the study carries, such as a target's boundary, under the effects.
    if (this.study.overlays && this.study.overlays.length > 0) {
      map.addSource('ev-overlays', { type: 'geojson', data: { type: 'FeatureCollection', features: this.study.overlays.flatMap((o) => o.rings.map((ring) => ({ type: 'Feature' as const, geometry: { type: 'Polygon' as const, coordinates: [ring.map((p) => [p[0], p[1]])] }, properties: { id: o.id, name: o.name } }))) } })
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
    setSourceData(map, SOURCES.sites, this.statics.sites)
    for (const e of this.study.entities) {
      if (e.label === false) continue
      const position = e.kind === 'site' ? e.position : e.kind === 'effect' ? e.center : null
      if (!position) continue
      const anchor = e.kind === 'site' ? (e.labelAnchor ?? 'left') : 'left'
      const marker = new Marker({ element: labelElement(e, events.onSelect), anchor, offset: labelOffset(anchor) }).setLngLat([position[0], position[1]])
      if (e.kind === 'site' && e.appearsAt === undefined) marker.addTo(map)
      this.markers.set(e.id, marker)
    }
    for (const e of this.study.entities) {
      if (e.kind !== 'track' || e.label === false) continue
      const anchor = e.labelAnchor ?? 'left'
      const marker = new Marker({ element: labelElement(e, events.onSelect), anchor, offset: labelOffset(anchor) })
      this.markers.set(e.id, marker)
    }
  }

  get lost(): boolean {
    return contextLost(this.map)
  }

  private padding(): Padding {
    const canvas = this.map.getCanvas()
    return this.covered(canvas.clientWidth, canvas.clientHeight)
  }

  setTrails(trails: Trails): void {
    this.trails = trails
    this.tracks?.setFade({ enabled: trails === 'fade' })
  }

  fly(move: CameraMove, durationMs?: number): void {
    flyCamera(this.map, this.padding(), move, durationMs)
  }

  flyToStep(camera: StepCamera, durationMs?: number): void {
    flyToStep(this.map, this.padding(), camera, this.study.view, durationMs)
  }

  /** Back to where the study opens, off the terrain first. */
  open(): void {
    this.terrainSync?.(false)
    this.fly({ center: this.study.view.center, zoom: this.study.view.zoom }, 2_000)
  }

  /** A slow drift of longitude whenever no flight is under way. */
  drift(): void {
    if (this.map.isMoving()) return
    const c = this.map.getCenter()
    this.map.jumpTo({ center: [c.lng + 0.025, c.lat] })
  }

  /** The moment of a detonation. */
  flash(e: EffectEntity): void {
    this.flashes?.flash(e.center[0], e.center[1], 40 + 24 * Math.log10(Math.max(1, e.effects.yieldKt)))
    // A study drawing its rings gets the moment drawn too. A study
    // laying down thousands does not, because it would be a
    // thousand elements and the marks are its language there.
    if (!e.compact) detonationBurst(this.map, e.center, e.effects.yieldKt)
  }

  /** Light a selection: its own tracks, the rest of its missile, and everything that missile or launch point struck. */
  select(id: string | null): void {
    const map = this.map
    const missile = missileOf(this.study, id)
    const launch = launchedFrom(this.study, id)
    // The selected vehicle, or the vehicles that delivered the selected detonation, come back out of the fade; the rest of the
    // missile, the bus and its other warheads, comes half way, as do the vehicles a selected launch point sent.
    const e = this.study.entities.find((x) => x.id === id)
    const lit = e?.kind === 'track' ? [e.id] : e?.kind === 'effect' ? (e.deliveredBy ?? []) : launch ? launch.tracks.map((t) => t.id) : []
    const faint = missile ? [missile.bus.id, ...missile.vehicles.map((v) => v.id)].filter((id) => !lit.includes(id)) : launch ? launch.vehicles.map((v) => v.id) : []
    this.tracks?.setHighlight(lit, faint)
    // The other detonations of the missile, or everything the launch point hit, ringed; the bus separation marked.
    const targets = (missile?.effects ?? launch?.effects ?? []).filter((x) => x.id !== id)
    const features: EvidenceFeature[] = targets.map((x) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [x.center[0], x.center[1]] }, properties: { evidence: 'modelled', id: x.id, role: 'target' } }))
    if (missile) features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [missile.separation.position[0], missile.separation.position[1]] }, properties: { evidence: 'modelled', id: `${missile.bus.id}-separation`, role: 'separation' } })
    if (map.getSource('ev-focus')) setSourceData(map, 'ev-focus', features)
    this.focusMarker?.remove()
    this.focusMarker = null
    if (missile) {
      const el = document.createElement('div')
      el.className = 'ev-focus-label'
      el.textContent = missile.kind === 'aircraft' ? `RELEASE · ${formatStudyTime(missile.separation.time)} · ${missile.vehicles.length} MISSILE${missile.vehicles.length > 1 ? 'S' : ''}` : `BUS SEPARATION · ${formatStudyTime(missile.separation.time)} · ${Math.round(missile.separation.altitude / 1000)} KM · ${missile.vehicles.length} RV`
      this.focusMarker = new Marker({ element: el, anchor: 'left', offset: [10, 0] }).setLngLat([missile.separation.position[0], missile.separation.position[1]]).addTo(map)
    }
  }

  /** What has to follow the camera as well as the clock, on every frame. */
  frame(time: number, now: number): void {
    const map = this.map
    // Cheap when unchanged; keeps terrain honest even if MapLibre never reports the fly-to ending.
    this.terrainSync?.()
    // The map's own padding is the space the panels leave clear, so that a
    // camera asked to centre on the target centres it where the target can
    // actually be seen. Without this the target sits in the middle of the
    // canvas and the log, which grows as the study runs, stands over it.
    // Recomputed a couple of times a second, and only written when it moves.
    // Not during a flight: writing the padding is a jump, and a jump stops the camera where it is.
    if (now - this.lastPad > 400 && !map.isMoving()) {
      this.lastPad = now
      const pad = this.padding()
      const k = `${pad.top}:${pad.bottom}:${pad.left}:${pad.right}`
      if (k !== this.padKey) {
        this.padKey = k
        map.setPadding(pad)
      }
    }
    // Labels on tracks that leave the surface are lifted to the vehicle's height every frame, since the camera may move without the clock.
    const layer = this.tracks
    if (layer) {
      for (const e of this.study.entities) {
        if (e.kind !== 'track' || !e.track.elevated) continue
        const marker = this.markers.get(e.id)
        if (!marker || !marker.getElement().isConnected) continue
        const p = e.track.positionAt(time)
        if (!p) continue
        const base = labelOffset(e.labelAnchor ?? 'left')
        const lift = layer.screenOffset(p[0], p[1], e.track.altitudeAt(time))
        marker.setOffset(lift ? [base[0] + lift[0], base[1] + lift[1]] : base)
      }
    }
    // Separation and release points appear on the trails as the clock passes them.
    // Rewritten at the same fifteen times a second as the other sources: a
    // lifted mark follows the camera, and a large study has thousands.
    if (this.separations.length > 0 && now - this.lastSeparations > 66) {
      this.lastSeparations = now
      const due = this.separations.filter((b) => time >= b.time)
      const fading = this.trails === 'fade'
      // A circle layer is anchored to the surface, so a mark on an
      // elevated trail would sit on the ground below the point it marks —
      // burnout is two hundred kilometres up. The fix is to draw it at
      // the surface position that *projects to the same pixel* as the
      // elevated one: lift by the layer's own screen offset, then
      // unproject. That has to be redone whenever the camera moves, so
      // while any trail is elevated the source is rewritten every pass
      // and the key carries the view.
      const lifted = layer !== null && this.study.entities.some((e) => e.kind === 'track' && e.track.elevated)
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
      const key = `${fading ? `${due.length}:${Math.round(time / 20)}` : String(due.length)}:${view}`
      if (key !== this.separationsKey) {
        this.separationsKey = key
        setSourceData(map, 'ev-separations', due.map((b) => ({ type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: at(b) }, properties: { evidence: 'modelled' as const, id: `${b.id}-${b.kind}`, kind: b.kind, age: fading ? Math.max(0, time - b.time) : 0 } })))
      }
    }
  }

  /** Draw the study at a moment. */
  draw({ time, burst, selected, crossed }: Picture, now: number): void {
    const map = this.map
    const timed = timedFeatures(this.study, time, burst, selected, !this.glTracks)
    if (this.glTracks) {
      this.tracks?.setTime(time)
    } else {
      setSourceData(map, SOURCES.vehicles, timed.vehicles)
      setSourceData(map, SOURCES.paths, [...this.statics.paths, ...timed.paths])
    }
    // Rings and areas only change with selection, burst mode or a spreading plume; flashes age slowly.
    const nextRingsKey = `${timed.rings.length}:${timed.areas.length}:${selected}:${burst}:${timed.animated ? Math.floor(now / 500) : ''}`
    if (nextRingsKey !== this.ringsKey) {
      this.ringsKey = nextRingsKey
      setSourceData(map, SOURCES.rings, [...this.statics.rings, ...timed.rings, ...this.appearedRings])
      setSourceData(map, SOURCES.areas, timed.areas)
    }
    const nextFlashesKey = `${timed.flashes.length}:${selected}`
    if (nextFlashesKey !== this.flashesKey || now - this.lastFlashes > 500) {
      this.flashesKey = nextFlashesKey
      this.lastFlashes = now
      setSourceData(map, SOURCES.flashes, timed.flashes)
    }
    // Sites that come into existence during the study: the source and the label follow the clock, and a flash marks the moment.
    const appearing = this.study.entities.filter((e): e is Extract<Entity, { kind: 'site' }> => e.kind === 'site' && e.appearsAt !== undefined)
    if (appearing.length > 0) {
      const due = appearing.filter((e) => time >= (e.appearsAt as number) && (e.vanishesAt === undefined || time < e.vanishesAt))
      const key = due.map((e) => e.id).join(',')
      if (key !== this.appearedKey) {
        this.appearedKey = key
        setSourceData(map, SOURCES.sites, [...this.statics.sites, ...due.map((e) => ({ type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: [e.position[0], e.position[1]] }, properties: { evidence: e.evidence, id: e.id } }))])
        this.appearedRings = due.filter((e) => e.uncertaintyMetres).map((e) => ({ type: 'Feature' as const, geometry: { type: 'LineString' as const, coordinates: geodesicCircle(e.position, e.uncertaintyMetres as number).map((p) => [p[0], p[1]]) }, properties: { evidence: (e.evidence === 'withheld' ? 'withheld' : 'inferred') as 'withheld' | 'inferred', id: `${e.id}-ring` } }))
        // A ring that encloses ground worth filling: the boost-phase reach, hatched.
        setSourceData(map, 'ev-reach', due.filter((e) => e.ringFill === 'hatch' && e.uncertaintyMetres).map((e) => ({ type: 'Feature' as const, geometry: { type: 'Polygon' as const, coordinates: [geodesicCircle(e.position, e.uncertaintyMetres as number).map((p) => [p[0], p[1]])] }, properties: { evidence: 'modelled' as const, id: `${e.id}-reach` } })))
        this.ringsKey = ''
      }
      for (const e of appearing) {
        const at = e.appearsAt as number
        const isDue = time >= at && (e.vanishesAt === undefined || time < e.vanishesAt)
        const marker = this.markers.get(e.id)
        if (marker) {
          if (isDue && !marker.getElement().isConnected) marker.addTo(map)
          else if (!isDue && marker.getElement().isConnected) marker.remove()
        }
        if (crossed(at)) {
          this.flashes?.flash(e.position[0], e.position[1], 22)
          // An aim point is chosen, not merely present, so it gets the
          // mark that says so: four brackets closing on the spot and a
          // ring collapsing into it. It removes itself when the animation
          // ends, and leaves nothing behind but the label and the CEP ring.
          if (/^aim-/.test(e.id)) reticle(map, e.position)
        }
      }
    }
    for (const e of this.study.entities) {
      const marker = this.markers.get(e.id)
      if (e.kind === 'track') {
        if (!marker) continue
        const p = e.track.positionAt(time)
        if (p) {
          marker.setLngLat([p[0], p[1]])
          if (!marker.getElement().isConnected) marker.addTo(map)
        } else if (marker.getElement().isConnected) marker.remove()
      } else if (e.kind === 'effect') {
        const due = time >= e.time
        // A radial flash when the running clock crosses the detonation; scrubbing does not flash.
        if (crossed(e.time)) this.flash(e)
        if (marker) {
          if (due && !marker.getElement().isConnected) marker.addTo(map)
          else if (!due && marker.getElement().isConnected) marker.remove()
        }
      }
    }
  }

  destroy(): void {
    this.markers.forEach((m) => m.remove())
    this.markers.clear()
    this.focusMarker?.remove()
    this.map.remove()
  }
}
