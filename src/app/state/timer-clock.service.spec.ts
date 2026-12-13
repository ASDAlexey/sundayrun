import { DOCUMENT } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { TIMER_SESSION, TIMER_SESSION_IDLE, TIMER_SESSION_STARTED_AT_EPOCH_MS } from '../core/timer/timer-session.mock';
import { TIMER_CLOCK_IDLE_MS, TIMER_TICK_INTERVAL_MS } from './timer-clock.constant';
import { TimerClockService } from './timer-clock.service';
import {
  CLOCK_MOCK_NOW_MS,
  CLOCK_SAMPLE_PREEMPTION_MS,
  FROZEN_ELAPSED_MS,
  MONOTONIC_STEP_MS,
  RESTORED_ELAPSED_MS,
  ROUNDED_STEP_MS,
  SKEWED_EPOCH_STEP_MS,
  SLEEP_ELAPSED_MS,
  timerClockDocumentMock,
  timerClockServiceMock,
} from './timer-clock.service.mock';
import { SSR_DOCUMENT_MOCK, TimerViewMock, VIEW_INTERVAL_ID, VIEW_MONOTONIC_MS, VIEW_NOW_MS, timerViewMock } from './timer-view.mock';
import { VISIBILITY_CHANGE_EVENT } from './wake-lock.constant';

describe('TimerClockService', () => {
  let view: TimerViewMock;
  let timerDocument: ReturnType<typeof timerClockDocumentMock>;

  beforeEach(() => {
    view = timerViewMock();
    timerDocument = timerClockDocumentMock(view);
    TestBed.configureTestingModule({ providers: [{ provide: DOCUMENT, useValue: timerDocument }] });
  });

  it('shows nothing until it is started, then ticks off the monotonic clock at 10 Hz', () => {
    const service = TestBed.inject(TimerClockService);

    expect(service.elapsedMs()).toBe(TIMER_CLOCK_IDLE_MS);
    expect(service.nowMs(), 'a tap before the mass start has no time to record').toBe(TIMER_CLOCK_IDLE_MS);

    service.start(TIMER_SESSION_IDLE);

    expect(service.elapsedMs()).toBe(TIMER_CLOCK_IDLE_MS);
    expect(view.setInterval).toHaveBeenCalledWith(expect.any(Function), TIMER_TICK_INTERVAL_MS);

    view.performance.now.mockReturnValue(VIEW_MONOTONIC_MS + MONOTONIC_STEP_MS);
    view.setInterval.mock.calls[0][0]();

    expect(service.elapsedMs(), 'the digits are whole milliseconds').toBe(ROUNDED_STEP_MS);
    expect(service.nowMs()).toBe(ROUNDED_STEP_MS);

    service.stop();

    expect(view.clearInterval).toHaveBeenCalledWith(VIEW_INTERVAL_ID);
    expect(service.elapsedMs(), 'the stopped clock keeps the time the race ended on').toBe(ROUNDED_STEP_MS);
    expect(service.nowMs(), 'and a split tapped right after the stop still lands right').toBe(ROUNDED_STEP_MS);

    service.stop();

    expect(view.clearInterval, 'stopping twice clears one timer').toHaveBeenCalledOnce();

    service.freeze(FROZEN_ELAPSED_MS);

    expect(service.elapsedMs(), 'a race that is over shows how long it took, with nothing ticking').toBe(FROZEN_ELAPSED_MS);
    expect(service.nowMs(), 'and the monotonic base is untouched, so «Отменить» can resume the race').toBe(ROUNDED_STEP_MS);
  });

  it.each([SLEEP_ELAPSED_MS, 0])('includes %i ms of sleep without counting active time twice', (sleepMs) => {
    const service = TestBed.inject(TimerClockService);
    service.start(TIMER_SESSION_IDLE);

    timerDocument.hidden = true;
    timerDocument.dispatchEvent(new Event(VISIBILITY_CHANGE_EVENT));
    view.Date.now.mockReturnValue(VIEW_NOW_MS + sleepMs + ROUNDED_STEP_MS);
    view.performance.now.mockReturnValue(VIEW_MONOTONIC_MS + ROUNDED_STEP_MS);
    timerDocument.hidden = false;
    timerDocument.dispatchEvent(new Event(VISIBILITY_CHANGE_EVENT));

    expect(service.elapsedMs(), 'the display updates immediately on return').toBe(sleepMs + ROUNDED_STEP_MS);

    view.setInterval.mock.calls[0][0]();

    expect(service.elapsedMs(), 'the next display tick keeps the same reading').toBe(sleepMs + ROUNDED_STEP_MS);
    expect(service.nowMs(), 'the current split reading matches the display').toBe(sleepMs + ROUNDED_STEP_MS);
  });

  it.each(['hidden', 'visible'])('does not count a delay between clock samples on %s as sleep', (visibility) => {
    const service = TestBed.inject(TimerClockService);
    service.start(TIMER_SESSION_IDLE);

    let elapsedMs = TIMER_CLOCK_IDLE_MS;
    let nextSampleDelayMs = visibility === 'hidden' ? CLOCK_SAMPLE_PREEMPTION_MS : TIMER_CLOCK_IDLE_MS;
    const sample = (baseMs: number): number => {
      const readingMs = baseMs + elapsedMs;
      elapsedMs += nextSampleDelayMs;
      nextSampleDelayMs = TIMER_CLOCK_IDLE_MS;

      return readingMs;
    };
    view.Date.now.mockImplementation(() => sample(VIEW_NOW_MS));
    view.performance.now.mockImplementation(() => sample(VIEW_MONOTONIC_MS));

    timerDocument.hidden = true;
    timerDocument.dispatchEvent(new Event(VISIBILITY_CHANGE_EVENT));
    elapsedMs += ROUNDED_STEP_MS;
    nextSampleDelayMs = visibility === 'visible' ? CLOCK_SAMPLE_PREEMPTION_MS : TIMER_CLOCK_IDLE_MS;
    timerDocument.hidden = false;
    timerDocument.dispatchEvent(new Event(VISIBILITY_CHANGE_EVENT));

    expect(service.nowMs()).toBe(ROUNDED_STEP_MS + CLOCK_SAMPLE_PREEMPTION_MS);
  });

  it('counts sleep for a finish recorded before the first display tick after waking', () => {
    const service = TestBed.inject(TimerClockService);
    timerDocument.hidden = true;
    service.start(TIMER_SESSION_IDLE);
    view.Date.now.mockReturnValue(VIEW_NOW_MS + SLEEP_ELAPSED_MS);
    timerDocument.hidden = false;

    expect(service.nowMs()).toBe(SLEEP_ELAPSED_MS);
    expect(service.elapsedMs(), 'the display also includes sleep before the next tick').toBe(SLEEP_ELAPSED_MS);

    timerDocument.dispatchEvent(new Event(VISIBILITY_CHANGE_EVENT));
    view.setInterval.mock.calls[0][0]();

    expect(service.elapsedMs()).toBe(SLEEP_ELAPSED_MS);
  });

  it('ignores wall clock changes while the page stays visible', () => {
    const service = TestBed.inject(TimerClockService);
    service.start(TIMER_SESSION_IDLE);
    view.Date.now.mockReturnValue(VIEW_NOW_MS + SLEEP_ELAPSED_MS);
    view.performance.now.mockReturnValue(VIEW_MONOTONIC_MS + ROUNDED_STEP_MS);

    expect(service.nowMs()).toBe(ROUNDED_STEP_MS);
  });

  it('resumes a race restored from localStorage where the dropped tab left it', () => {
    const service = TestBed.inject(TimerClockService);

    view.Date.now.mockReturnValue(TIMER_SESSION_STARTED_AT_EPOCH_MS + RESTORED_ELAPSED_MS);
    service.start(TIMER_SESSION);

    expect(service.elapsedMs(), 'the base is rebuilt from the session own start stamp').toBe(RESTORED_ELAPSED_MS);

    view.Date.now.mockReturnValue(TIMER_SESSION_STARTED_AT_EPOCH_MS + SKEWED_EPOCH_STEP_MS);
    service.start(TIMER_SESSION);

    expect(service.elapsedMs(), 'a system clock that jumped backwards cannot make a split negative').toBe(TIMER_CLOCK_IDLE_MS);
    expect(view.clearInterval, 'restarting stops the previous tick').toHaveBeenCalledOnce();
  });

  it('stops ticking and ignores visibility changes when the injector goes down', () => {
    const service = TestBed.inject(TimerClockService);

    service.start(TIMER_SESSION_IDLE);
    service.ngOnDestroy();
    timerDocument.hidden = true;
    timerDocument.dispatchEvent(new Event(VISIBILITY_CHANGE_EVENT));
    view.Date.now.mockReturnValue(VIEW_NOW_MS + SLEEP_ELAPSED_MS);
    timerDocument.hidden = false;
    timerDocument.dispatchEvent(new Event(VISIBILITY_CHANGE_EVENT));

    expect(view.clearInterval).toHaveBeenCalledWith(VIEW_INTERVAL_ID);
    expect(service.elapsedMs(), 'the display does not change after teardown').toBe(TIMER_CLOCK_IDLE_MS);
  });

  it('exposes a stand-in of the same surface for the components that will consume it', () => {
    const mock = timerClockServiceMock();

    expect(mock.elapsedMs()).toBe(TIMER_CLOCK_IDLE_MS);
    expect(mock.nowMs()).toBe(CLOCK_MOCK_NOW_MS);

    mock.start(TIMER_SESSION);
    mock.stop();

    expect(mock.start).toHaveBeenCalledWith(TIMER_SESSION);
    expect(mock.stop).toHaveBeenCalledOnce();
  });
});

describe('TimerClockService without a window', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [{ provide: DOCUMENT, useValue: SSR_DOCUMENT_MOCK }] });
  });

  it('starts and stops without a clock to read during prerender', () => {
    const service = TestBed.inject(TimerClockService);

    service.start(TIMER_SESSION);
    service.stop();

    expect(service.elapsedMs()).toBe(TIMER_CLOCK_IDLE_MS);
    expect(service.nowMs()).toBe(TIMER_CLOCK_IDLE_MS);
  });
});
