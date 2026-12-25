import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { clamp, formatTime } from './math'
import type { Mark } from './watermark'
import './kadr-trim.css'

/**
 * Two-handle trim rail over a filmstrip, ported from kadr-crop's
 * VideoTrimSlider: drag a yellow handle to cut, drag the middle to slide the
 * window, and the time labels ride with the handles. Handles snap to the
 * nearest filmstrip frame, so the cut is picked by looking at the pictures.
 */
type Props = {
  durationMs: number
  startMs: number
  endMs: number
  /** Filmstrip data URLs, evenly spread over the whole duration. */
  thumbs: string[]
  /** Playhead position in ms; ignored while the user drags the needle. */
  currentMs: number
  /** Suspected watermarks drawn as amber bands, like in kadr-crop. */
  marks: Mark[]
  playing: boolean
  onScrubStart: () => void
  /** Fires on every frame of a handle or window drag. */
  onChange: (startMs: number, endMs: number) => void
  /** Fires when the finger lifts: seek the preview to the new window start. */
  onCommit: (startMs: number, endMs: number) => void
  /** Fires while the user drags the needle; the preview shows the frame. */
  onSeek: (ms: number) => void
  onSeekEnd: (ms: number) => void
}

const MIN_WINDOW_MS = 500
/** Grab radius around a handle, in px at a 320px rail; scaled with width. */
const GRAB_PX = 26
const SNAP_PART = 0.012
const NEEDLE_PX = 15

type Mode = 'start' | 'end' | 'pan' | 'needle'

export default function TrimTimeline({
  durationMs,
  startMs,
  endMs,
  thumbs,
  currentMs,
  marks,
  playing,
  onScrubStart,
  onChange,
  onCommit,
  onSeek,
  onSeekEnd,
}: Props) {
  const railRef = useRef<HTMLDivElement>(null)
  const needleRef = useRef<HTMLSpanElement>(null)
  const needleDragRef = useRef(false)
  const [dragMode, setDragMode] = useState<Mode | null>(null)

  const span = Math.max(1, endMs - startMs)
  const pct = (ms: number) => `${(ms / Math.max(1, durationMs)) * 100}%`

  const windowPct = durationMs > 0 ? (span / durationMs) * 100 : 100
  /** Time of each filmstrip picture; marks are drawn at their real position. */
  const frameMs = (index: number) =>
    thumbs.length < 2 || durationMs <= 0 ? 0 : (durationMs * index) / (thumbs.length - 1)

  function msFromEvent(event: ReactPointerEvent): number {
    const rail = railRef.current
    if (!rail || durationMs <= 0) return 0
    const rect = rail.getBoundingClientRect()
    const t = clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1)
    return Math.round(t * durationMs)
  }

  /** Nearest filmstrip frame time, so the cut lands on a visible picture. */
  function snapMs(ms: number): number {
    const count = thumbs.length
    if (count < 2 || durationMs <= 0) return ms
    const step = durationMs / (count - 1)
    const nearest = Math.round(ms / step) * step
    return Math.abs(nearest - ms) <= durationMs * SNAP_PART ? clamp(nearest, 0, durationMs) : ms
  }

  function move(mode: Mode, ms: number) {
    if (mode === 'start') {
      onChange(clamp(ms, 0, endMs - MIN_WINDOW_MS), endMs)
    } else if (mode === 'end') {
      onChange(startMs, clamp(ms, startMs + MIN_WINDOW_MS, durationMs))
    } else if (mode === 'pan') {
      const next = clamp(ms - span / 2, 0, durationMs - span)
      onChange(next, next + span)
    } else {
      onSeek(clamp(ms, 0, durationMs))
    }
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (durationMs <= 0) return
    const rail = railRef.current
    if (!rail) return
    const rect = rail.getBoundingClientRect()
    const x = event.clientX - rect.left
    const ms = msFromEvent(event)
    const startX = (startMs / Math.max(1, durationMs)) * rect.width
    const endX = (endMs / Math.max(1, durationMs)) * rect.width
    let mode: Mode
    if (Math.abs(x - startX) <= GRAB_PX && Math.abs(x - startX) <= Math.abs(x - endX)) {
      mode = 'start'
    } else if (Math.abs(x - endX) <= GRAB_PX) {
      mode = 'end'
    } else if (x > startX && x < endX && windowPct > 3) {
      mode = 'pan'
    } else {
      // Elsewhere on the rail: jump and drag the needle (VideoScrubber).
      mode = 'needle'
      needleDragRef.current = true
      onScrubStart()
      move('needle', ms)
    }
    if (mode !== 'needle') onScrubStart()
    setDragMode(mode)
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic events from tests cannot capture; window listeners still work.
    }
    event.preventDefault()
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!dragMode) return
    move(dragMode, snapMs(msFromEvent(event)))
  }

  function finish() {
    if (!dragMode) return
    setDragMode(null)
    needleDragRef.current = false
    // Read the live values from refs, not from this render's closure.
    const rail = railRef.current
    const live = (fraction: string) =>
      rail ? Math.round((parseFloat(fraction) / 100) * durationMs) : 0
    if (dragMode === 'needle') {
      onSeekEnd(live(needleRef.current?.style.left ?? '0'))
    } else {
      const handles = rail ? Array.from(rail.querySelectorAll<HTMLElement>('.ktrim-handle')) : []
      onCommit(
        handles[0] ? live(handles[0].style.left) : startMs,
        handles[1] ? live(handles[1].style.left) : endMs,
      )
    }
  }

  useEffect(() => {
    if (!dragMode) return
    const stop = () => finish()
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
    return () => {
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragMode, startMs, endMs, currentMs])

  return (
    <div className="ktrim">
      <div
        ref={railRef}
        className={`ktrim-rail ${dragMode ? 'is-drag' : ''}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        role="slider"
        aria-label="Обрезка по времени"
        aria-valuemin={0}
        aria-valuemax={durationMs}
        aria-valuenow={startMs}
      >
        {thumbs.map((thumb, index) => {
          const at = frameMs(index)
          const frameMarks = marks.filter(
            (mark) => mark.enabled && at >= mark.startMs && at <= mark.endMs,
          )
          return (
            <span className="ktrim-cell" key={index}>
              <img className="ktrim-frame" src={thumb} alt="" draggable={false} />
              {frameMarks.map((mark) => (
                <span
                  key={mark.id}
                  className={`ktrim-box ${mark.kind === 'appearing' ? 'is-veil' : ''}`}
                  title={`Знак ${mark.kind === 'static' ? '' : '(всплывающая плашка) '}`.trim()}
                  style={{
                    left: `${mark.left * 100}%`,
                    top: `${mark.top * 100}%`,
                    width: `${Math.max(0, mark.right - mark.left) * 100}%`,
                    height: `${Math.max(0, mark.bottom - mark.top) * 100}%`,
                  }}
                />
              ))}
            </span>
          )
        })}
        {thumbs.length === 0 && <span className="ktrim-empty" />}
        {marks.map((mark) =>
          mark.enabled ? (
            <span
              key={mark.id}
              className={`ktrim-mark ${mark.kind === 'appearing' ? 'is-veil' : ''}`}
              style={{ left: pct(mark.startMs), width: pct(Math.max(0, mark.endMs - mark.startMs)) }}
            />
          ) : null,
        )}
        <span className="ktrim-dim" style={{ right: pct(durationMs - endMs) }} />
        <span className="ktrim-dim" style={{ left: 0, width: pct(startMs) }} />
        <span
          className="ktrim-window"
          style={{ left: pct(startMs), width: pct(Math.max(0, endMs - startMs)) }}
        />
        <span className={`ktrim-handle ${dragMode === 'start' ? 'is-drag' : ''}`} style={{ left: pct(startMs) }} />
        <span className={`ktrim-handle ${dragMode === 'end' ? 'is-drag' : ''}`} style={{ left: pct(endMs) }} />
        <span
          ref={needleRef}
          className={`ktrim-needle ${dragMode === 'needle' ? 'is-drag' : ''} ${playing ? 'is-play' : ''}`}
          style={{ left: pct(clamp(currentMs, 0, durationMs)) }}
        />
        {windowPct >= 26 ? (
          <>
            <span className="ktrim-time is-start" style={{ left: pct(startMs) }}>
              {formatTime(startMs)}
            </span>
            <span className="ktrim-time is-end" style={{ left: pct(endMs) }}>
              {formatTime(endMs)}
            </span>
            <span className="ktrim-len" style={{ left: pct(startMs + span / 2) }}>
              Останется {formatTime(span)}
            </span>
          </>
        ) : (
          <span className="ktrim-time is-mid" style={{ left: pct(startMs + span / 2) }}>
            {formatTime(startMs)}–{formatTime(endMs)} · {formatTime(span)}
          </span>
        )}
      </div>
      <p className="ktrim-hint">
        Ползунок — листать · жёлтые ручки — обрезать · «Останется» — длина отрезка после обрезки
      </p>
    </div>
  )
}
