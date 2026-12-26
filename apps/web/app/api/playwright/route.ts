/**
 * Playwright Agent API Gateway
 * Headless Chromium browser agent for PURPCLAW
 * Actions: navigate, click, type, screenshot, dom, extract, execute, status
 *
 * BROWSE EGRESS IS GATED BY lib/browse-policy.js — the one canonical control
 * plane. Every URL that leaves this process (the initial navigation, every
 * redirect, every subresource) is evaluated there before a socket is opened,
 * so this route cannot be used to reach cloud metadata, loopback, or a private
 * LAN host no matter which action is used or what the page does next.
 *
 * Verdict handling, per the control plane's own contract:
 *   DENY (blocked === true)  → refused. Unconditionally, no override in-body.
 *   ASK  (blocked === false) → this HTTP surface has no approval queue, so ASK
 *     is ALSO refused here rather than silently downgraded to a pass. Treating
 *     ASK as ALLOW is precisely the bypass this gate exists to close: the
 *     default `standard` profile ASKs on browser_open, so a lenient gate would
 *     permit every navigation in the default install. ASK carries
 *     needsApproval:true so a client can tell "refused" from "needs a human".
 *   ALLOW                    → proceeds.
 *
 * An operator opens ASK deliberately, either by setting the policy profile
 * (lib/browse-policy.js) or by presenting PURPCLAW_BROWSE_OPERATOR_TOKEN —
 * a server-side secret compared in constant time, never a body field, because a
 * caller that could simply declare itself operator-initiated would defeat the
 * gate. DENY stays refused either way: operatorInitiatedClearsDeny is false.
 *
 * If the control plane cannot be loaded, every action is refused. A gate that
 * fails open is not a gate.
 */
import { NextRequest, NextResponse } from 'next/server';
import { chromium } from 'playwright';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as dns from 'dns';
import * as crypto from 'crypto';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
let page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launch>>['newPage']>> | null = null;
let lastUrl: string | null = null;

const SCREENSHOT_PATH = path.join(os.tmpdir(), 'purpclaw-playwright-screenshot.png');

/** Tool names the permission profile is written against. */
const ACTION_TOOL: Record<string, string> = {
  navigate: 'browser_open',
  click: 'browser_click',
  type: 'browser_type',
  execute: 'browser_js',
  dom: 'browser_get_content',
  extract: 'browser_get_content',
  scroll: 'browser_observe',
  screenshot: 'browser_screenshot',
  status: 'browser_observe',
};

/** Subresource fetches are reads, so they take the read rung of the profile. */
const SUBRESOURCE_TOOL = 'browser_get_content';

type BrowseVerdict = {
  decision: 'ALLOW' | 'DENY' | 'ASK';
  blocked: boolean;
  code: string;
  reason: string;
  host: string | null;
};

/** The single live page, typed once so the gate and the handler agree. */
type AgentPage = Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launch>>['newPage']>>;

let policyModule: any = null;
let policyLoadAttempted = false;

/**
 * Lazy handle on the control plane. Required at call time, never at module
 * load: browse-policy resolves its state dir from lib/paths.js and must not be
 * able to take the route down at import time.
 */
function policy(): any | null {
  if (!policyLoadAttempted) {
    policyLoadAttempted = true;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      policyModule = require('../../../../../lib/browse-policy.js');
    } catch {
      policyModule = null;
    }
  }
  return policyModule;
}

/** Constant-time comparison so the operator token cannot be probed byte by byte. */
function tokenMatches(presented: string | null): boolean {
  const expected = process.env.PURPCLAW_BROWSE_OPERATOR_TOKEN;
  if (!expected || !presented) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(presented, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Resolve the hostname so a public name pointing at 127.0.0.1 (DNS
 * rebinding) is judged by the address it actually connects to, not by its
 * innocent-looking name.
 *
 * Returns null when the name does not resolve. That is a refusal, not a
 * pass-through: we cannot prove where the socket goes, and this gate fails
 * closed.
 */
async function resolveHost(url: string): Promise<string | null | undefined> {
  let parsed: URL;
  let hostname: string;
  try {
    parsed = new URL(url);
    hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  } catch {
    return null; // unparseable → refuse; the control plane would refuse too.
  }
  // Only network schemes have an address to look up. For anything else
  // (file:, data:, javascript:, …) resolution must not run: it would answer
  // HOST_UNRESOLVED and mask the control plane's own, far more precise
  // SCHEME_NOT_ALLOWED verdict. Scheme judgement belongs to the policy, so
  // hand it straight over.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (!hostname) return null;
  // An IP literal needs no lookup; the control plane classifies it directly.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) return undefined;
  try {
    const res = await dns.promises.lookup(hostname, { all: false });
    return res?.address || null;
  } catch {
    return null;
  }
}

/**
 * The single gate. Returns the control plane's verdict; never throws, and
 * never invents an ALLOW. `operatorInitiated` must only ever come from the
 * server-side operator token, never from the request body.
 */
async function evaluateEgress(
  tool: string,
  url: string,
  opts: { operatorInitiated?: boolean } = {},
): Promise<BrowseVerdict> {
  const BROWSE = policy();
  if (!BROWSE || typeof BROWSE.evaluate !== 'function') {
    return {
      decision: 'DENY',
      blocked: true,
      code: 'CONTROL_PLANE_UNAVAILABLE',
      reason: 'the browse control plane could not be loaded, so no egress can be authorised',
      host: null,
    };
  }

  const resolvedHost = await resolveHost(url);
  if (resolvedHost === null) {
    return {
      decision: 'DENY',
      blocked: true,
      code: 'HOST_UNRESOLVED',
      reason: 'refusing a target whose address cannot be resolved: the destination cannot be vetted',
      host: null,
    };
  }

  let v: BrowseVerdict;
  try {
    // Synchronous today; awaited so a future async control plane keeps working.
    v = await BROWSE.evaluate({
      tool,
      url,
      resolvedHost,
      operatorInitiated: opts.operatorInitiated === true,
    });
  } catch (e: unknown) {
    return {
      decision: 'DENY',
      blocked: true,
      code: 'CONTROL_PLANE_ERROR',
      reason: `the browse control plane failed to evaluate this call and refused it: ${
        e instanceof Error ? e.message : String(e)
      }`,
      host: null,
    };
  }

  if (!v || typeof v.decision !== 'string') {
    return {
      decision: 'DENY',
      blocked: true,
      code: 'CONTROL_PLANE_ERROR',
      reason: 'the browse control plane returned an unusable verdict; refusing rather than guessing',
      host: null,
    };
  }
  return { ...v, blocked: v.blocked === true };
}

/**
 * Render a non-ALLOW verdict. DENY is a flat 403. ASK is also a refusal on
 * this surface, distinguished by needsApproval so a client can tell it apart.
 */
function refusal(verdict: BrowseVerdict) {
  return NextResponse.json(
    {
      ok: false,
      error: verdict.reason,
      code: verdict.code,
      decision: verdict.decision,
      blocked: verdict.blocked,
      needsApproval: verdict.decision === 'ASK',
    },
    { status: 403 },
  );
}

async function getPage() {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
    await page.setViewportSize({ width: 1280, height: 800 });
    await installEgressGate(page);
  }
  return page!;
}

/**
 * Intercept every request the page attempts, not just the navigation the
 * caller asked for. Without this, an allowed URL that redirects — or a page
 * that fetches an iframe, an image or an XHR to a denied host — walks the
 * egress the gate just vetted, which is the bypass in its most obvious form.
 */
async function installEgressGate(target: AgentPage) {
  await target.route('**/*', async (route) => {
    const request = route.request();
    const url = request.url();
    // about:blank and data: are not network egress and cannot carry a request
    // off-box; the control plane would refuse them, so do not ask it about them.
    if (/^(about|data|blob):/i.test(url)) {
      await route.continue().catch(() => {});
      return;
    }
    const isNavigation = request.isNavigationRequest();
    const verdict = await evaluateEgress(isNavigation ? 'browser_open' : SUBRESOURCE_TOOL, url);
    if (verdict.decision === 'ALLOW') {
      await route.continue().catch(() => {});
      return;
    }
    await route.abort('blockedbyclient').catch(() => {});
  });
}

async function capture(): Promise<string> {
  const p = await getPage();
  await p.screenshot({ path: SCREENSHOT_PATH, fullPage: false });
  return SCREENSHOT_PATH;
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const { action } = body;

  // Operator initiation is a server-side secret, never a body field: a caller
  // that could simply assert it would clear every ASK and reopen the gate.
  const operatorInitiated = tokenMatches(req.headers.get('x-purpclaw-operator-token'));

  try {
    if (action === 'navigate') {
      const { url } = body;
      if (!url || typeof url !== 'string') {
        return NextResponse.json({ ok: false, error: 'url required' });
      }
      // The navigation itself, before a socket is opened. The request
      // interceptor re-checks this same URL and every URL it reaches next.
      const verdict = await evaluateEgress(ACTION_TOOL.navigate, url, { operatorInitiated });
      if (verdict.decision !== 'ALLOW') return refusal(verdict);
      const p = await getPage();
      await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      lastUrl = url;
      const title = await p.title().catch(() => '');
      return NextResponse.json({ ok: true, url, title });
    }

    // Actions below do not name a destination — they act on whatever page is
    // loaded. That page's origin was vetted when it was loaded, but it may have
    // moved since (a prior action, a redirect), so re-check it before acting.
    const actingActions = ['screenshot', 'dom', 'click', 'type', 'scroll', 'extract', 'execute', 'status'];
    if (actingActions.includes(action)) {
      const p = await getPage();
      const current = p.url();
      // A page with no real origin (about:blank, the first call in a session)
      // has no egress to authorise; the actions are local-only.
      if (/^https?:/i.test(current)) {
        const verdict = await evaluateEgress(ACTION_TOOL[action] || 'browser_observe', current, {
          operatorInitiated,
        });
        if (verdict.decision !== 'ALLOW') return refusal(verdict);
      }
    }

    if (action === 'screenshot') {
      const sp = await capture();
      const buf = fs.readFileSync(sp);
      return new NextResponse(buf, {
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' },
      });
    }

    if (action === 'dom') {
      const p = await getPage();
      const body_html = await p.evaluate(() => document.body?.innerHTML || '').catch(() => '');
      return NextResponse.json({ ok: true, url: p.url(), title: await p.title().catch(() => ''), html: body_html.slice(0, 5000) });
    }

    if (action === 'click') {
      const { selector } = body;
      if (!selector) return NextResponse.json({ ok: false, error: 'selector required' });
      const p = await getPage();
      await p.click(selector, { timeout: 5000 }).catch(() => {});
      return NextResponse.json({ ok: true, url: p.url() });
    }

    if (action === 'type') {
      const { selector, text, pressEnter } = body;
      if (!selector || text === undefined) return NextResponse.json({ ok: false, error: 'selector and text required' });
      const p = await getPage();
      await p.fill(selector, text);
      if (pressEnter) await p.press(selector, 'Enter');
      return NextResponse.json({ ok: true });
    }

    if (action === 'scroll') {
      const { direction = 'down', amount = 500 } = body;
      const p = await getPage();
      const dy = direction === 'up' ? -Math.abs(amount) : amount;
      await p.evaluate((y) => window.scrollBy(0, y), dy);
      return NextResponse.json({ ok: true });
    }

    if (action === 'extract') {
      const { selector } = body;
      const p = await getPage();
      let text = '';
      if (selector) {
        text = (await p.locator(selector).first().textContent().catch(() => '')) ?? '';
      } else {
        text = (await p.locator('body').first().textContent().catch(() => '')) ?? '';
      }
      return NextResponse.json({ ok: true, text: (text || '').slice(0, 2000) });
    }

    if (action === 'execute') {
      const { code } = body;
      if (!code) return NextResponse.json({ ok: false, error: 'code required' });
      const p = await getPage();
      const result = await p.evaluate(code).catch((e: Error) => ({ error: e.message }));
      return NextResponse.json({ ok: true, result });
    }

    if (action === 'status') {
      const p = await getPage();
      return NextResponse.json({
        ok: true,
        browser_alive: browser?.isConnected() || false,
        current_url: p?.url() || null,
        last_url: lastUrl,
      });
    }

    return NextResponse.json({ ok: false, error: 'unknown action' }, { status: 400 });
  } catch (e: unknown) {
    const err = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ ok: false, error: err }, { status: 500 });
  }
}

export async function GET() {
  try {
    // GET is a screenshot of the live page, which is egress the caller did not
    // name. Same gate, same tool tier as the POST screenshot action.
    const p = await getPage();
    const current = p.url();
    if (/^https?:/i.test(current)) {
      const verdict = await evaluateEgress('browser_screenshot', current);
      if (verdict.decision !== 'ALLOW') return refusal(verdict);
    }
    const sp = await capture();
    const buf = fs.readFileSync(sp);
    return new NextResponse(buf, {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' },
    });
  } catch (e: unknown) {
    const err = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ ok: false, error: err }, { status: 500 });
  }
}
