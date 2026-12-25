import { Map as MapLibreMap, setWorkerUrl } from 'maplibre-gl'
// MapLibre 6 looks for its worker beside its own module URL, which a bundled
// site does not provide; Vite builds the worker and its shared chunk under a
// hashed name and hands back the URL, which MapLibre is told to use.
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'
import type { LngLat } from '../geo/geodesy.ts'
import { contextLost, watchContext } from './context-loss.ts'
import { TERRAIN_MIN_ZOOM } from './descent.ts'
import { createAtlasStyle, TERRAIN_ATTRIBUTION } from './style.ts'

export interface BaseMapOptions {
  center: LngLat
  zoom: number
  pitch?: number
  bearing?: number
}

/** One MapLibre map with the Grid/84 style. The atlas, the studies and the labs all start here. */
export function createBaseMap(container: HTMLElement, options: BaseMapOptions): MapLibreMap {
  setWorkerUrl(maplibreWorkerUrl)
  const map = new MapLibreMap({
    container,
    style: createAtlasStyle(),
    center: [options.center[0], options.center[1]],
    zoom: options.zoom,
    pitch: options.pitch ?? 0,
    bearing: options.bearing ?? 0,
    maxPitch: 70,
    // Open by default on wide maps, collapsed behind the toggle on narrow ones, as the OpenStreetMap guidelines ask.
    attributionControl: { customAttribution: TERRAIN_ATTRIBUTION },
    canvasContextAttributes: { antialias: true },
  })
  watchContext(map)
  // Dev-only handle for inspecting the live map from the browser console.
  if (import.meta.env.DEV) Object.assign(window, { __grid84: map })
  return map
}

/**
 * Terrain is meaningful below the orbital threshold and conflicts with the
 * globe above it. Returns a function that applies the rule for the current
 * zoom, so callers can also force it off before flying back to orbit.
 */
export function installTerrainSync(map: MapLibreMap): (force?: boolean) => void {
  let enabled = false
  const sync = (force?: boolean) => {
    // Setting terrain on a map without a style throws; the rebuilt style brings back the terrain it had.
    if (contextLost(map)) return
    const wanted = force ?? map.getZoom() >= TERRAIN_MIN_ZOOM
    if (wanted === enabled) return
    enabled = wanted
    map.setTerrain(wanted ? { source: 'terrain', exaggeration: 1 } : null)
  }
  map.on('zoomend', () => sync())
  map.on('style.load', () => sync())
  return sync
}
