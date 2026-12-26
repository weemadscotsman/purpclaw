import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

/**
 * GET /api/harness/parity
 * Returns harness parity status for Web UI rendering.
 * Gate E — Presentation parity: CLI, TUI, and Web render results consistently.
 */

export async function GET() {
  try {
    // packages/ is two levels up from app/api/harness/parity/
    const root = process.cwd();
    let parityStatus: ReturnType<typeof import("../../../../../../packages").parityStatus> | null = null;
    let loadError = "";

    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pkg = require(`${root}/packages`) as typeof import("../../../../../../packages");
      parityStatus = pkg.parityStatus();
    } catch (e) {
      loadError = e instanceof Error ? e.message : String(e);
    }

    if (!parityStatus) {
      return NextResponse.json(
        { error: "packages not accessible", detail: loadError },
        { status: 503 }
      );
    }

    const st = parityStatus;
    return NextResponse.json({
      phase:       st.phase,
      shared:      st.shared,
      harness:     st.harness,
      gates: {
        A_contract:     st.gateA,
        B_context:      st.gateB,
        C_execution:    st.gateC,
        D_verification: st.gateD,
        E_presentation: st.gateE,
        F_audit:        st.gateF,
      },
      ready: !!(st.gateA && st.gateB && st.gateC && st.gateD && st.gateE && st.gateF),
      blueprint: "PURPCLAW_AGENT_HARNESS_PARITY_BLUEPRINT.md",
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
