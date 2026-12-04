// Owns one explicit command attempt, including the offer's one-use selection.
export function createTeslaMonCommandPreview({
  render, onEnd, isVisible, timers = globalThis, now = () => performance.now(),
  previewMs = 5000, lookupMs = 12000,
}) {
  let active = null;
  let nextId = 0;
  const owns = attempt => Boolean(attempt && active === attempt);
  const current = attempt => owns(attempt) && !attempt.signal.aborted && isVisible(attempt);

  function clearTimer(attempt, key) {
    timers.clearTimeout(attempt[key]);
    attempt[key] = null;
  }

  function update(attempt, fields) {
    if (!current(attempt)) return false;
    Object.assign(attempt.view, fields);
    render(attempt, attempt.view);
    return true;
  }

  function cancel({resumeWake = true} = {}) {
    const attempt = active;
    if (!attempt) return;
    active = null;
    clearTimer(attempt, 'countdown');
    clearTimer(attempt, 'lookup');
    attempt.controller.abort();
    render(attempt, null);
    attempt.view = {};
    onEnd(attempt, {resumeWake});
  }

  function begin(context) {
    cancel({resumeWake: false});
    const controller = new AbortController();
    active = {
      ...context, id: ++nextId, controller, signal: controller.signal,
      view: {}, countdown: null, lookup: null,
    };
    return active;
  }

  function stopLookup(attempt) {
    clearTimer(attempt, 'lookup');
  }

  function startLookup(attempt, onTimeout) {
    if (!current(attempt)) return;
    stopLookup(attempt);
    attempt.lookup = timers.setTimeout(() => {
      attempt.lookup = null;
      if (!current(attempt)) return;
      onTimeout();
      attempt.controller.abort();
    }, lookupMs);
  }

  function offer(attempt, candidate, commit, onRetry) {
    if (!current(attempt)) return;
    stopLookup(attempt);
    let consumed = false;
    let deadline;
    function play() {
      if (consumed || !current(attempt)) return;
      consumed = true;
      clearTimer(attempt, 'countdown');
      update(attempt, {seconds: null, onPlay: null, message: 'Waiting for playback…'});
      commit();
    }
    // Render before taking the deadline. The first tick cannot run until the
    // browser has returned from this event and had a chance to paint the offer.
    update(attempt, {candidate, seconds: Math.ceil(previewMs / 1000),
      message: '', onPlay: play, onRetry, retryLabel: 'Stop & retry'});
    deadline = now() + previewMs;
    function tick() {
      if (consumed || !current(attempt)) return;
      const remaining = deadline - now();
      if (remaining <= 0) { play(); return; }
      update(attempt, {seconds: Math.ceil(remaining / 1000)});
      attempt.countdown = timers.setTimeout(tick, remaining % 1000 || 1000);
    }
    attempt.countdown = timers.setTimeout(tick, previewMs % 1000 || 1000);
  }

  return Object.freeze({
    begin, cancel, current, owns, update, startLookup, stopLookup, offer,
    get active() { return active; },
  });
}
