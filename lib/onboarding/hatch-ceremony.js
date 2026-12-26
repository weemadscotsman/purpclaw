'use strict';
/**
 * lib/onboarding/hatch-ceremony.js — Orchestrates the hatch → birth → adoption chain.
 *
 * Single entry point for L3 (UI ceremony) and for L4 (acceptance battery).
 * The ceremony chain is:
 *
 *   SEALING LOCAL VAULT
 *     → VERIFYING PROVIDERS
 *     → VERIFYING ROUTER
 *     → VERIFYING MEMORY
 *     → VERIFYING TOOLS
 *     → CHECKING PRIVACY BOUNDARY
 *     → TVG 1 ✓ TVG 2 ✓ TVG 3 ✓
 *     → IDENTITY CERTIFIED
 *     → PURPCLAW <NAME> IS ALIVE
 *
 * Hatch fails closed at any gate. The state machine stays in HATCH_SEAL until
 * all gates pass; only then does it advance to HATCH_CELEBRATION.
 *
 * Gates are owned by L3 (lib/onboarding/tvg-onboarding.js). L1's ceremony
 * accepts gate receipts as inputs from the caller — the ceremony itself does
 * NOT reach into runtime subsystems. This keeps L1 testable without booting
 * unified_api or the agent tower.
 */
const os = require('os');

/**
 * @param {object} opts
 * @param {object} opts.stateMachine - lib/onboarding/onboarding-state instance
 * @param {object} opts.registry     - lib/onboarding/certificate-registry instance
 * @param {object} opts.gates        - { G1, G2, G3 } receipts from L3 gate verifiers
 * @param {object} opts.profile      - { purpclawName, operator, location? }
 * @returns {{ ok, steps, birth, adoption, welcomePack, reason? }}
 */
function runHatch({ stateMachine, registry, gates, profile }) {
  const steps = [];
  const step = (name, ok, detail) => {
    steps.push({ name, ok: ok !== false, detail: detail || null, at: new Date().toISOString() });
    return ok !== false;
  };

  // Sanity: the state machine must be in HATCH_SEAL.
  const current = stateMachine.current();
  if (current.state !== 'HATCH_SEAL') {
    return {
      ok: false,
      steps,
      reason: `hatch requires state HATCH_SEAL, currently ${current.state}`,
    };
  }

  // Step 1 — SEALING LOCAL VAULT
  // (L3 supplies a receipt here from pocket-vault unlock/init. L1 just records it.)
  step('SEALING LOCAL VAULT', !!gates && !!gates.vault && gates.vault.ok, gates && gates.vault);
  if (!gates || !gates.vault || !gates.vault.ok) {
    return { ok: false, steps, reason: 'vault not sealed' };
  }

  // Step 2 — VERIFYING PROVIDERS
  step('VERIFYING PROVIDERS', !!gates.providers && gates.providers.ok, gates.providers);
  if (!gates.providers || !gates.providers.ok) {
    return { ok: false, steps, reason: 'provider verification failed' };
  }

  // Step 3 — VERIFYING ROUTER
  step('VERIFYING ROUTER', !!gates.router && gates.router.ok, gates.router);
  if (!gates.router || !gates.router.ok) {
    return { ok: false, steps, reason: 'router verification failed' };
  }

  // Step 4 — VERIFYING MEMORY
  step('VERIFYING MEMORY', !!gates.memory && gates.memory.ok, gates.memory);
  if (!gates.memory || !gates.memory.ok) {
    return { ok: false, steps, reason: 'memory verification failed' };
  }

  // Step 5 — VERIFYING TOOLS
  step('VERIFYING TOOLS', !!gates.tools && gates.tools.ok, gates.tools);
  if (!gates.tools || !gates.tools.ok) {
    return { ok: false, steps, reason: 'tools verification failed' };
  }

  // Step 6 — CHECKING PRIVACY BOUNDARY
  step('CHECKING PRIVACY BOUNDARY', !!gates.privacy && gates.privacy.ok, gates.privacy);
  if (!gates.privacy || !gates.privacy.ok) {
    return { ok: false, steps, reason: 'privacy boundary check failed' };
  }

  // Step 7 — Record G1/G2/G3 passes on the state machine.
  for (const g of ['G1', 'G2', 'G3']) {
    const receipt = gates[g] || gates['gate' + g];
    if (!receipt || !receipt.ok) {
      return { ok: false, steps, reason: `TVG ${g} did not pass` };
    }
    const r = stateMachine.gatePass(g, receipt);
    if (!r.ok) return { ok: false, steps, reason: `gatePass(${g}) failed: ${r.reason}` };
  }
  step('TVG G1 ✓ TVG G2 ✓ TVG G3 ✓', true);

  // Step 8 — Advance state machine and mint birth cert.
  const adv = stateMachine.advance('HATCH_CELEBRATION');
  if (!adv.ok) return { ok: false, steps, reason: 'cannot advance to HATCH_CELEBRATION: ' + adv.reason };

  const purpclawName = (profile && profile.purpclawName) || (stateMachine.current().purpclaw && stateMachine.current().purpclaw.name) || 'unborn';
  const operator = (profile && profile.operator) || (stateMachine.current().operator && stateMachine.current().operator.displayName) || 'operator';
  const platform = `${os.platform()} ${os.release()}`;
  const hostLabel = os.hostname();

  const birthInput = {
    purpclawName,
    operatorDisplayName: operator,
    operatorAlias: (profile && profile.operatorAlias) || null,
    location: (profile && profile.location) || null,
    platform,
    hostLabel,
    purpclawVersion: (profile && profile.purpclawVersion) || '0.0.0',
    configuredProviders: (profile && profile.configuredProviders) || [],
    routingMode: (profile && profile.routingMode) || 'AUTO',
    memoryStatus: (profile && profile.memoryStatus) || 'local',
    toolsStatus: (profile && profile.toolsStatus) || 'ready',
    privacyMode: 'LOCAL-FIRST',
    tvgPassed: true,
  };

  const birthResult = registry.issueBirth(birthInput);
  if (!birthResult.ok) return { ok: false, steps, reason: 'birth cert mint failed' };
  const birthCert = birthResult.cert;

  stateMachine.advance('BIRTH_CERTIFICATE');
  stateMachine.advance('ADOPTION_CEREMONY');
  step('IDENTITY CERTIFIED', true, birthCert.serial);

  // Step 9 — Adoption cert, immediately following birth per spec §8.
  const adoptionInput = {
    purpclawName,
    operatorDisplayName: operator,
    operatorAlias: (profile && profile.operatorAlias) || null,
    homeLabel: (profile && profile.homeLabel) || hostLabel,
    birthCertId: birthCert.certId,
    birthCertHash: birthCert.serial,   // serial serves as human-readable handle
    adoptionDate: new Date().toISOString(),
  };
  const adoptionResult = registry.issueAdoption(adoptionInput);
  if (!adoptionResult.ok) return { ok: false, steps, reason: 'adoption cert mint failed' };
  const adoptionCert = adoptionResult.cert;

  stateMachine.advance('ADOPTION_CERTIFICATE');
  stateMachine.advance('WELCOME_PACK');

  // Step 10 — Welcome pack (UI-side rendering happens in L3/L4; L1 just structures it).
  const welcomePack = {
    purpclawName,
    operator,
    birth: { certId: birthCert.certId, serial: birthCert.serial, issuedAt: birthCert.issuedAt },
    adoption: { certId: adoptionCert.certId, serial: adoptionCert.serial, issuedAt: adoptionCert.issuedAt },
    routingSummary: profile && profile.routingSummary ? profile.routingSummary : null,
    privacySummary: { mode: 'LOCAL-FIRST', telemetryDefault: 'off' },
    recoveryInstructions: 'Recovery key was shown at vault init. To re-key, run the hatch ceremony from a fresh install.',
  };

  stateMachine.advance('COMPLETE');
  step(`PURPCLAW ${purpclawName.toUpperCase()} IS ALIVE`, true, birthCert.serial);

  return {
    ok: true,
    steps,
    birth: birthCert,
    adoption: adoptionCert,
    welcomePack,
  };
}

/**
 * Build the live seal sequence for the UI ceremony screen. Returns the array
 * of step names in order — the UI ticks through them as receipts land.
 */
function sealSequence() {
  return [
    'SEALING LOCAL VAULT',
    'VERIFYING PROVIDERS',
    'VERIFYING ROUTER',
    'VERIFYING MEMORY',
    'VERIFYING TOOLS',
    'CHECKING PRIVACY BOUNDARY',
    'TVG 1 ✓ TVG 2 ✓ TVG 3 ✓',
    'IDENTITY CERTIFIED',
    'PURPCLAW IS ALIVE',
  ];
}

module.exports = { runHatch, sealSequence };
