import type { CustomLayerInterface, Map as MapLibreMap } from 'maplibre-gl'

/**
 * A browser may take the WebGL context away, which phones do when the page is
 * in the background or memory runs short, and hand it back later. MapLibre
 * then rebuilds its own style, sources and images from a snapshot, but it
 * cannot rebuild a custom layer, and until the style has loaded again the map
 * has none to change.
 */

const lost = new WeakSet<MapLibreMap>()

/** Follow a map's context, so `contextLost` can answer for it. */
export function watchContext(map: MapLibreMap): void {
  map.on('webglcontextlost', () => lost.add(map))
  map.on('style.load', () => lost.delete(map))
}

/** True from the moment the context goes until the rebuilt style can be drawn on again. */
export function contextLost(map: MapLibreMap): boolean {
  return lost.has(map)
}

/** Add a custom layer, and put it back in the same place whenever the style is rebuilt without it. */
export function addLastingLayer(map: MapLibreMap, layer: CustomLayerInterface, beforeId?: string): void {
  map.addLayer(layer, beforeId)
  map.on('style.load', () => {
    if (!map.getLayer(layer.id)) map.addLayer(layer, beforeId)
  })
}
