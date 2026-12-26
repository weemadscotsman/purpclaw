'use strict';
/**
 * lib/cli/canon.js — canonical read client shared by CLI (and reusable by TUI).
 *
 * The whole point of "one runtime, five surfaces": every surface reads the SAME
 * Core API the web cockpit reads, so nobody keeps a private copy that drifts.
 * These helpers hit the running Core on PORTS.api and fail honestly when it is
 * not up, rather than falling back to a stale local file.
 */
async function canon(ctx, pathname) {
  try { return await ctx.httpGet(ctx.PORTS.api, pathname, 5000); }
  catch (e) { return { __down: true, error: e.message }; }
}
function isDown(ctx, r) {
  if (r && r.__down) {
    const c = (x, v) => (ctx.col ? ctx.col(x, v) : v);
    console.log('');
    console.log(c(ctx.C.red, `  Core API not reachable on :${ctx.PORTS.api} — is PurpClaw running?`));
    console.log(c(ctx.C.gray, '  Start it with:  purpclaw start'));
    console.log('');
    return true;
  }
  return false;
}
module.exports = { canon, isDown };
