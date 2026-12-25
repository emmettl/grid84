import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { formatStudyTime } from '../engine/clock.ts'
import { drawsTracksInGl } from '../engine/features.ts'
import { MapStage } from '../engine/map-stage.ts'
import { StudyPlayer } from '../engine/player.ts'
import { allCounted, resultOf, sumsOf, type StudyResult } from '../engine/sums.ts'
import { useFold } from '../hud/collapse.ts'
import { ReadingSheet } from '../hud/sheets.tsx'
import type { Burst } from '../models/casualties.ts'
import { EvidenceLegend } from './EvidenceLegend.tsx'
import { launchedFrom, missileOf } from './missile.ts'
import { OutcomePanel } from './OutcomePanel.tsx'
import { panelPadding } from './panel-padding.ts'
import { ProvenancePanel } from './ProvenancePanel.tsx'
import { fmt } from './readouts.ts'
import type { Study } from './study.ts'
import { Timeline } from './Timeline.tsx'

const RATES = [1, 10, 60, 600, 3_600]

/** Driving the study from outside: run at this rate from the start, orbit the camera, and report when the clock and the sums have finished. */
export interface LoopOptions {
  rate: number
  onFinished: (result: StudyResult) => void
}

/**
 * The console a study is read at. The study itself is played by the
 * `StudyPlayer`; this shows what it says and passes on what is pressed. One
 * console plays one study: give it a `key` to change it for another.
 */
export function StudyView({ study, loop, autoplay }: { study: Study; loop?: LoopOptions; autoplay?: { rate: number } }) {
  const [player] = useState(() => new StudyPlayer(study, { rate: loop?.rate ?? autoplay?.rate, playing: !!loop || !!autoplay, orbit: !!loop }))
  const { clock, bounds, steps, burst, trails, selectedId, gridName, outcomes, falloutOutcomes, unions } = useSyncExternalStore(player.subscribe, player.snapshot)
  const container = useRef<HTMLDivElement>(null)
  const hud = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = container.current
    if (!element) return
    return player.mount((events) => new MapStage(element, player.study, (width, height) => panelPadding(hud.current, width, height), events))
  }, [player])

  // The toggles and the variants fold away; the clock, the transport and the scrubber do not.
  const fold = useFold('study')
  const effectCount = useMemo(() => study.entities.filter((e) => e.kind === 'effect').length, [study])
  const glTracks = useMemo(() => drawsTracksInGl(study), [study])
  const sums = useMemo(() => sumsOf(study, outcomes, falloutOutcomes), [study, outcomes, falloutOutcomes])
  const missile = useMemo(() => missileOf(study, selectedId), [study, selectedId])
  const launch = useMemo(() => launchedFrom(study, selectedId), [study, selectedId])
  const selected = study.entities.find((e) => e.id === selectedId) ?? null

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

  // The loop is told when the clock has reached the end and every detonation has been summed, or after a grace period if the sums cannot finish.
  const loopRef = useRef(loop)
  useEffect(() => {
    loopRef.current = loop
  }, [loop])
  const finished = useRef(false)
  useEffect(() => {
    if (!loopRef.current || finished.current || clock.playing || clock.time < bounds.end - 1) return
    const report = () => {
      if (finished.current) return
      finished.current = true
      loopRef.current?.onFinished(resultOf(study, sums, unions))
    }
    if (allCounted(sums, unions)) {
      report()
      return
    }
    const grace = window.setTimeout(report, 20_000)
    return () => window.clearTimeout(grace)
  }, [clock.playing, clock.time, bounds.end, sums, unions, study])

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

  return (
    <div className="study">
      <div ref={container} className="atlas-map" aria-label={`${study.title} globe`} />
      <div className="atlas-vignette" aria-hidden="true" />
      <div ref={hud} className={`study-hud${loop ? ' study-hud--loop' : ''}`}>
        <header className="hud-brand study-brand">
          <span>SurfaceStudies · Terminal Atlas</span>
          <strong>{study.title}</strong>
          <span>{study.subtitle}</span>
        </header>

        <section className={`clock${fold.folded ? ' is-folded' : ''}`} aria-label="Study clock">
          <div className="clock-time">{formatStudyTime(clock.time)}</div>
          <div className="clock-controls">
            {/* While the clock is stopped this is the thing to press, and it says so. */}
            <button type="button" className={clock.playing ? 'is-active' : 'is-primed'} onClick={() => player.setPlaying(!clock.playing)}>
              {clock.playing ? 'HOLD' : 'RUN'}
            </button>
            {/* A study may open at a rate of its own, such as the atlas strike at twenty; it gets a button of its own so the running rate is always lit. */}
            {(RATES.includes(clock.rate) ? RATES : [...RATES, clock.rate].sort((a, b) => a - b)).map((rate) => (
              <button key={rate} type="button" className={`clock-rate${clock.rate === rate ? ' is-active' : ''}`} onClick={() => player.setRate(rate)}>
                {rate}×
              </button>
            ))}
            <button
              type="button"
              className="clock-reset"
              onClick={() => player.rewind()}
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
                      onClick={() => player.setTrails(mode)}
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
                    <button key={mode} type="button" className={burst === mode ? 'is-active' : ''} onClick={() => player.setBurst(mode)}>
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
          <Timeline steps={steps} bounds={bounds} time={clock.time} onScrub={(time) => player.scrub(time)} onStep={(direction) => player.step(direction)} />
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
                <button type="button" onClick={() => e.entityId && player.select(e.entityId)} disabled={!e.entityId}>
                  {e.text}
                </button>
              </li>
            ))}
          </ol>
        </section>

        <ProvenancePanel study={study} selected={selected} missile={missile} launch={launch} burst={burst} outcomes={outcomes} falloutOutcomes={falloutOutcomes} onSelect={player.select} />

        <OutcomePanel study={study} effectCount={effectCount} aggregate={{ ...sums.attacker, computed: sums.all }} defence={sums.defender} unions={unions} gridName={gridName} falloutHorizon={falloutHorizon} />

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
