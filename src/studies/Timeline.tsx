import { formatStudyTime, type ClockBounds } from '../engine/clock.ts'
import { positionOf, stepAt, stepFrom, timeAt, type TimelineStep } from '../engine/timeline.ts'

/** Slider units from end to end: fine enough to drag across a gap on a wide screen, coarse enough for an arrow key to be seen to move. */
const RANGE = 1_000

interface TimelineProps {
  steps: TimelineStep[]
  bounds: ClockBounds
  time: number
  onScrub: (time: number) => void
  onStep: (direction: 1 | -1) => void
}

/**
 * The study's events as something to move along: a step either way, what the
 * clock is on, and a slider on which each gap between two events takes the
 * same room. The scale is not the clock's, so the panel says what it is.
 */
export function Timeline({ steps, bounds, time, onScrub, onStep }: TimelineProps) {
  const at = stepAt(steps, time)
  const current = steps[at]
  const back = stepFrom(steps, time, -1)
  const on = stepFrom(steps, time, 1)
  return (
    <div className="timeline">
      <div className="timeline-steps">
        <button type="button" disabled={back === null} aria-label={back === null ? 'Previous event' : `Previous event: ${steps[back].text}`} onClick={() => onStep(-1)}>
          <span aria-hidden="true">‹</span>
        </button>
        <p className={`timeline-now${current?.detonation ? ' is-detonation' : ''}`}>
          <span>
            Step {at + 1} of {steps.length}
          </span>
          <strong>{current?.text ?? 'Before the first event'}</strong>
        </p>
        <button type="button" disabled={on === null} aria-label={on === null ? 'Next event' : `Next event: ${steps[on].text}`} onClick={() => onStep(1)}>
          <span aria-hidden="true">›</span>
        </button>
      </div>
      <div className="timeline-track">
        <input
          type="range"
          min={0}
          max={RANGE}
          step={1}
          value={Math.round(positionOf(steps, bounds, time) * RANGE)}
          aria-label="Scrub study time"
          aria-valuetext={`${formatStudyTime(time)}${current ? `, ${current.text}` : ''}`}
          onChange={(event) => onScrub(timeAt(steps, bounds, Number(event.target.value) / RANGE))}
        />
        <div className="timeline-ticks" aria-hidden="true">
          {steps.map((s, i) => (
            <i key={s.time} className={`${s.detonation ? 'is-detonation' : ''}${i <= at ? ' is-past' : ''}`} style={{ left: `${positionOf(steps, bounds, s.time) * 100}%` }} />
          ))}
        </div>
      </div>
      <div className="clock-bounds">
        <span>{formatStudyTime(bounds.start)}</span>
        <span title="Every gap between two events takes the same room on this slider, however long it lasted">Spaced by event</span>
        <span>{formatStudyTime(bounds.end)}</span>
      </div>
    </div>
  )
}
