import type { Map as MapLibreMap } from 'maplibre-gl'
import type { LngLat } from '../geo/geodesy.ts'
import type { CameraMove, Study } from '../studies/study.ts'
import { zoomForFrame, type StepCamera } from './timeline.ts'

/** How much of each side of the map the interface over it covers, in pixels. The interface says; the camera only keeps clear of it. */
export interface Padding {
  top: number
  bottom: number
  left: number
  right: number
}

/**
 * A zoom that frames a set of points across the clear width, for the case
 * where MapLibre declines to work one out. At zoom z a 512-pixel tile spans
 * the world, so the scale is 40,075 km · cos φ / (512 · 2^z) metres a pixel.
 */
function zoomForSpan(map: MapLibreMap, pad: Padding, points: LngLat[]): number {
  const lons = points.map((p) => p[0])
  const lats = points.map((p) => p[1])
  const lat = (Math.min(...lats) + Math.max(...lats)) / 2
  const clearPx = Math.max(120, map.getCanvas().clientWidth - pad.left - pad.right)
  const spanDeg = Math.max(Math.max(...lons) - Math.min(...lons), (Math.max(...lats) - Math.min(...lats)) * 1.6, 0.01)
  const spanMetres = (spanDeg / 360) * 40_075_017 * Math.max(0.2, Math.cos((lat * Math.PI) / 180))
  return Math.max(0.6, Math.min(16, Math.log2((40_075_017 * Math.cos((lat * Math.PI) / 180) * clearPx) / (512 * spanMetres))))
}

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
export function flyCamera(map: MapLibreMap, padding: Padding, c: CameraMove, durationMs = c.durationMs ?? 4_000): void {
  const duration = reducedMotion() ? 0 : durationMs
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
  const zoom = c.fit && c.fit.length > 1 ? Math.min(c.zoom, zoomForSpan(map, padding, c.fit)) : c.zoom
  map.flyTo({ center: [c.center[0], c.center[1]], zoom, padding, pitch: c.pitch ?? 0, bearing: c.bearing ?? 0, duration, essential: true })
}

function reducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Fly to the camera of a step on the timeline, whichever way it came by it. */
export function flyToStep(map: MapLibreMap, padding: Padding, camera: StepCamera, view: Study['view'], durationMs?: number): void {
  if (camera.kind === 'authored') return flyCamera(map, padding, camera.move, durationMs)
  if (camera.kind === 'opening') return flyCamera(map, padding, { center: view.center, zoom: view.zoom }, durationMs ?? 2_000)
  const canvas = map.getCanvas()
  const clear = Math.min(canvas.clientWidth - padding.left - padding.right, canvas.clientHeight - padding.top - padding.bottom)
  flyCamera(map, padding, { center: camera.frame.center, zoom: zoomForFrame(camera.frame, clear) }, durationMs ?? 3_000)
}
