import type { LngLat } from '../geo/geodesy.ts'
import { geodesicCircle } from '../geo/shapes.ts'
import type { EvidenceFeature } from '../map/evidence-layers.ts'
import type { TrackSpec } from '../map/track-scene.ts'
import { radiusForPsi, type Burst } from '../models/casualties.ts'
import { plume } from '../models/fallout.ts'
import { busIdOf } from '../studies/missile.ts'
import type { Entity, Study } from '../studies/study.ts'

/** What a study looks like at a moment, as geometry: the same study and time always give the same shapes. */

/** Studies with more tracks than this draw them through the WebGL layer instead of GeoJSON sources. */
const GL_TRACK_THRESHOLD = 100

/** The WebGL layer draws large studies and any study whose tracks leave the surface, which GeoJSON cannot. */
export function drawsTracksInGl(study: Study): boolean {
  return study.entities.filter((e) => e.kind === 'track').length > GL_TRACK_THRESHOLD || study.entities.some((e) => e.kind === 'track' && e.track.elevated)
}

/** A point on a trail worth a mark once the clock has passed it. */
export interface Separation {
  id: string
  time: number
  position: LngLat
  altitude: number
  kind: string
}

/** Buses and carrier aircraft: the tracks that release other tracks; their ends are the separation and release points. */
export function separationsOf(study: Study): Separation[] {
  const parents = new Set(study.entities.filter((e) => e.kind === 'track' && busIdOf(e.id) !== e.id).map((e) => busIdOf(e.id)))
  return study.entities.filter((e): e is Extract<Entity, { kind: 'track' }> => e.kind === 'track' && parents.has(e.id)).map((e) => {
    const child = study.entities.find((c): c is Extract<Entity, { kind: 'track' }> => c.kind === 'track' && busIdOf(c.id) === e.id && c.id !== e.id)
    const at = child ? child.track.waypoints[0] : e.track.waypoints[e.track.waypoints.length - 1]
    // The altitude matters: burnout is 200 km up and separation not much
    // lower, and a mark drawn at the ground beneath them is not on the trail.
    return { id: e.id, time: at.time, position: at.position, altitude: at.altitude ?? 0, kind: child && /-cm\d+$/.test(child.id) ? 'release' : 'separation' }
  }).concat(study.entities.flatMap((e) => (e.kind === 'track' && e.marks ? e.marks.map((m) => ({ id: `${e.id}-${m.kind}`, time: m.time, position: m.position, altitude: m.altitude, kind: m.kind as string })) : [])))
}

export function staticFeatures(study: Study) {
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
export function modeOf(e: Entity & { kind: 'effect' }, burst: Burst): Burst {
  return e.fallout ? burst : (e.burst ?? burst)
}

function effectRings(e: Entity & { kind: 'effect' }, mode: Burst) {
  const burst = modeOf(e, mode)
  if (burst === 'air') return e.effects.rings
  // Surface burst: overpressure rings shrink to the contact-burst radii; thermal and fireball rings are kept as drawn.
  return e.effects.rings.map((r) => (r.key.startsWith('psi') ? { ...r, radius: radiusForPsi(e.effects.yieldKt, Number(r.key.slice(3)), 'surface') } : r))
}

export function trackSpecs(study: Study): TrackSpec[] {
  const specs: TrackSpec[] = []
  for (const e of study.entities) {
    if (e.kind === 'track') specs.push({ id: e.id, track: e.track, route: e.route.evidence, evidence: e.evidence, side: e.side ?? 'attacker', vehicle: e.vehicle ?? 'missile', reveal: e.reveal })
  }
  return specs
}

/** Timed geometry for the GeoJSON sources. `tracks` is false when the WebGL layer draws vehicles and flown paths. */
export function timedFeatures(study: Study, time: number, burst: Burst, selectedId: string | null, tracks: boolean) {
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
