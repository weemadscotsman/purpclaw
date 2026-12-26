'use strict';

function unsuccessfulDone(event) {
  if (!event || event.type !== 'done') return false;
  if (event.maxTurnsHit === true || event.completionBlocked === true || event.ok === false) return true;
  return ['blocked', 'failed', 'incomplete', 'partial', 'unverified']
    .includes(String(event.status || '').toLowerCase());
}

function completionFailureMessage(event) {
  if (event?.maxTurnsHit) return `agent stopped at the explicit turn limit (${event.turns || 0} turns) before verified completion`;
  return `agent completion is ${String(event?.status || 'unverified')}: ${String(event?.reason || event?.error || 'the completion gate did not verify the result')}`;
}

module.exports = { unsuccessfulDone, completionFailureMessage };
