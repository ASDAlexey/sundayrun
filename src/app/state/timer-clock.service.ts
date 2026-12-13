import { DOCUMENT, type OnDestroy, Service, inject, signal } from '@angular/core';

import { type TimerSession } from '../core/timer/timer-session.interface';
import { TIMER_CLOCK_IDLE_MS, TIMER_CLOCK_SAMPLE_TOLERANCE_MS, TIMER_TICK_INTERVAL_MS } from './timer-clock.constant';
import { VISIBILITY_CHANGE_EVENT } from './wake-lock.constant';

@Service()
export class TimerClockService implements OnDestroy {
  readonly #document = inject(DOCUMENT);
  readonly #view = this.#document.defaultView;
  readonly #elapsedMs = signal(TIMER_CLOCK_IDLE_MS);

  /** Ticks every 30 ms while the race runs, freezes on `stop` at the time the race ended. */
  readonly elapsedMs = this.#elapsedMs.asReadonly();

  #baseMs: number | null = null;
  #hiddenSince: { epochMs: number; monotonicMs: number } | null = null;
  #stopTick: (() => void) | null = null;

  ngOnDestroy(): void {
    this.stop();
  }

  /** Sets the base off the session's own start stamp and starts ticking; restarting is safe. */
  start(session: TimerSession): void {
    this.stop();
    this.#baseMs = this.#baseFor(session);
    this.#tick();

    const view = this.#view;

    if (view === null) {
      return;
    }

    this.#document.addEventListener(VISIBILITY_CHANGE_EVENT, this.#onVisibilityChange);
    this.#onVisibilityChange();
    const tickId = view.setInterval(() => this.#tick(), TIMER_TICK_INTERVAL_MS);

    this.#stopTick = (): void => {
      view.clearInterval(tickId);
      this.#document.removeEventListener(VISIBILITY_CHANGE_EVENT, this.#onVisibilityChange);
    };
  }

  /** Stops the repaint; the base survives, so a split recorded right after a stop still lands right. */
  stop(): void {
    this.#stopTick?.();
    this.#stopTick = null;
    this.#hiddenSince = null;
  }

  /**
   * Puts a reading on the digits that nothing is measuring. A measurement opened again tomorrow is
   * `finished`, so no tick ever runs for it — and without this the headline figure of a race that
   * took twenty minutes reads «00:00,00» while the line under it says five people finished.
   *
   * The monotonic base is deliberately left where it was: «Отменить» can put a finished race back on
   * the clock, and the digits then have to resume from the mass start, never from this number.
   */
  freeze(elapsedMs: number): void {
    this.stop();
    this.#elapsedMs.set(elapsedMs);
  }

  /** Elapsed time since the mass start, including any estimated sleep. */
  nowMs(): number {
    if (this.#baseMs === null) {
      return TIMER_CLOCK_IDLE_MS;
    }

    const monotonicMs = this.#monotonicMs();
    const missedSleepMs = this.#missedSleepMs();
    this.#baseMs -= missedSleepMs;
    const elapsedMs = Math.max(TIMER_CLOCK_IDLE_MS, Math.round(monotonicMs - this.#baseMs));

    if (missedSleepMs > TIMER_CLOCK_IDLE_MS) {
      this.#elapsedMs.set(elapsedMs);
    }

    return elapsedMs;
  }

  readonly #onVisibilityChange = (): void => {
    if (this.#document.hidden) {
      this.#hiddenSince ??= { monotonicMs: this.#monotonicMs(), epochMs: this.#epochMs() };
      return;
    }

    if (this.#hiddenSince !== null) {
      this.#tick();
    }
  };

  #missedSleepMs(): number {
    const hiddenSince = this.#hiddenSince;

    if (hiddenSince === null || this.#document.hidden) {
      return TIMER_CLOCK_IDLE_MS;
    }

    this.#hiddenSince = null;

    // Bracket the wall-clock interval so preemption between reads cannot look like sleep.
    const epochElapsedMs = this.#epochMs() - hiddenSince.epochMs;
    const monotonicElapsedMs = this.#monotonicMs() - hiddenSince.monotonicMs;
    const missingMs = epochElapsedMs - monotonicElapsedMs;

    return missingMs > TIMER_CLOCK_SAMPLE_TOLERANCE_MS ? missingMs : TIMER_CLOCK_IDLE_MS;
  }

  /** A session that has not started yet is at zero; one restored mid-race resumes where it was. */
  #baseFor(session: TimerSession): number {
    const monotonicMs = this.#monotonicMs();

    if (session.startedAtEpochMs === null) {
      return monotonicMs;
    }

    return monotonicMs - (this.#epochMs() - session.startedAtEpochMs);
  }

  #tick(): void {
    this.#elapsedMs.set(this.nowMs());
  }

  #monotonicMs(): number {
    return this.#view?.performance.now() ?? TIMER_CLOCK_IDLE_MS;
  }

  #epochMs(): number {
    return this.#view?.Date.now() ?? TIMER_CLOCK_IDLE_MS;
  }
}
