/**
 * What happens to unfinished jobs (ES module, pure). The queue is kept across browser restarts, and a summary that did not finish
 * (stopped by the student, interrupted by a closed browser, failed, or paused on a model) stays listed until it is resumed or
 * discarded. Its progress is in the IndexedDB draft, so resuming continues from the last saved step.
 */
export const STOPPED_BY_USER = 'Stopped by you. Progress is saved: press Resume to continue.';
export const INTERRUPTED = 'Interrupted (the browser or the extension was closed). Progress is saved: press Resume to continue.';

/** Can this queue item be picked up again? */
export const isResumable = (item) => item?.kind === 'summary' && ['paused', 'stopped', 'error'].includes(item.status);

/** Mark items whose worker is gone. `match` picks them (default: everything queued or running, as after a restart). Mutates; returns them. */
export function interrupt(items, match = (i) => i.status === 'running' || i.status === 'queued') {
  const hit = items.filter(match);
  for (const item of hit) {
    if (item.kind === 'summary') { item.status = 'stopped'; item.message = INTERRUPTED; }
    else { item.status = 'error'; item.message = 'Interrupted. Try again.'; }
  }
  return hit;
}

/** Put a resumable item back in the queue (mutates). Saved progress is never thrown away once the job has started. */
export function requeue(item, skip = '') {
  item.status = 'queued';
  if (item.startedAt) { item.resume = true; item.regenerate = false; }
  if (skip) item.skip = [...new Set([...(item.skip || []), skip])];
  delete item.pause;
  delete item.message;
  return item;
}
