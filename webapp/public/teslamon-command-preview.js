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

  function bindSelection(attempt, commit, onRetry) {
    let consumed = false;
    function select(chosen) {
      if (consumed || !current(attempt)) return false;
      consumed = true;
      clearTimer(attempt, 'countdown');
      update(attempt, {
        candidate: chosen, choices: null, unverified: false, seconds: null,
        onPlay: null, onShowAlternates: null, onBackToChat: null,
        onRetry, retryLabel: 'Stop & retry', message: 'Waiting for playback…',
      });
      commit(chosen);
      return true;
    }
    return {
      get consumed() { return consumed; },
      select,
      toChoices: list => list.map(item => ({candidate: item, onSelect: () => { select(item); }})),
    };
  }

  function offer(attempt, candidate, commit, onRetry, {alternates = [], onBackToChat = null} = {}) {
    if (!current(attempt)) return;
    stopLookup(attempt);
    const list = [candidate, ...(Array.isArray(alternates) ? alternates : [])].filter(Boolean).slice(0, 3);
    if (!list.length) return;
    const selection = bindSelection(attempt, commit, onRetry);
    let showingChoices = false;
    let deadline;
    function play() {
      if (showingChoices) return;
      selection.select(candidate);
    }
    function showAlternates() {
      if (selection.consumed || showingChoices || !current(attempt)) return;
      showingChoices = true;
      clearTimer(attempt, 'countdown');
      update(attempt, {
        candidate: null, choices: selection.toChoices(list), unverified: false, seconds: null,
        onPlay: null, onShowAlternates: null, onBackToChat, onRetry, retryLabel: 'Retry',
        message: 'Choose a video to play.',
      });
    }
    // Render before taking the deadline. The first tick cannot run until the
    // browser has returned from this event and had a chance to paint the offer.
    update(attempt, {
      candidate, choices: null, seconds: Math.ceil(previewMs / 1000),
      message: '', onPlay: play,
      onShowAlternates: list.length > 1 ? showAlternates : null,
      onBackToChat: null,
      onRetry, retryLabel: 'Stop & retry',
    });
    deadline = now() + previewMs;
    function tick() {
      if (selection.consumed || showingChoices || !current(attempt)) return;
      const remaining = deadline - now();
      if (remaining <= 0) { play(); return; }
      update(attempt, {seconds: Math.ceil(remaining / 1000)});
      attempt.countdown = timers.setTimeout(tick, remaining % 1000 || 1000);
    }
    attempt.countdown = timers.setTimeout(tick, previewMs % 1000 || 1000);
  }

  function offerChoices(attempt, candidates, commit, onRetry, {unverified = false, onBackToChat = null} = {}) {
    if (!current(attempt)) return;
    stopLookup(attempt);
    clearTimer(attempt, 'countdown');
    const list = (Array.isArray(candidates) ? candidates : []).filter(Boolean).slice(0, 3);
    if (!list.length) return;
    const selection = bindSelection(attempt, commit, onRetry);
    update(attempt, {
      candidate: null, choices: selection.toChoices(list), unverified: Boolean(unverified), seconds: null,
      message: unverified
        ? 'Unverified YouTube results. Check the title and creator before choosing.'
        : 'Choose a video to play.',
      onPlay: null, onShowAlternates: null, onBackToChat,
      onRetry, retryLabel: 'Retry',
    });
  }

  return Object.freeze({
    begin, cancel, current, owns, update, startLookup, stopLookup, offer, offerChoices,
    get active() { return active; },
  });
}
