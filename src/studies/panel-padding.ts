import type { Padding } from '../engine/camera.ts'

/**
 * The part of the map the panels leave clear. On a wide screen the study's
 * panels take a column each side; on a phone they take the top and the
 * bottom. A camera that fits its points to the whole canvas puts them
 * under a panel, so the padding is measured from the panels themselves.
 */
function clearPadding(hud: HTMLElement | null, w: number, h: number): Padding {
  const margin = Math.max(24, Math.round(Math.min(w, h) * 0.06))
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
export function panelPadding(hud: HTMLElement | null, w: number, h: number): Padding {
  const pad = clearPadding(hud, w, h)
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
