import { NextRequest, NextResponse } from 'next/server';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function pocketDir() {
  const env = process.env.POCKET_DIR;
  if (env) return env;
  return path.join(os.homedir(), '.purpclaw', 'pocket');
}

function statePath() {
  return path.join(pocketDir(), 'spend-state.json');
}

function configPath() {
  return path.join(pocketDir(), 'spend-config.json');
}

function logPath() {
  return path.join(pocketDir(), 'spend-log.jsonl');
}

const DEFAULT_CONFIG = {
  dailyTokenCap: 1_000_000,
  monthlyTokenCap: 25_000_000,
  perRequestCap: 16_000,
  maxRequestsPerMinute: 30,
  maxRequestsPerDay: 5_000,
  costPer1K: {
    openai: 0.03, anthropic: 0.015, gemini: 0.001,
    deepseek: 0.001, openrouter: 0.005, ollama: 0, default: 0.01,
  },
};

export async function GET(req: NextRequest) {
  try {
    const sp = statePath();
    const cp = configPath();
    const lp = logPath();

    let state = { dailyTokens: 0, dailyRequests: 0, dailyCost: 0, monthlyTokens: 0, lastReset: null };
    let config = { ...DEFAULT_CONFIG };
    let recentLogs: unknown[] = [];

    try {
      const raw = JSON.parse(fs.readFileSync(sp, 'utf-8'));
      // Support both old (no lastReset) and new state shapes
      state = { dailyTokens: 0, dailyRequests: 0, dailyCost: 0, monthlyTokens: 0, lastReset: null, ...raw };
    } catch {}

    try {
      config = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(cp, 'utf-8')) };
    } catch {}

    // Last 50 log lines for sparkline
    try {
      if (fs.existsSync(lp)) {
        const lines = fs.readFileSync(lp, 'utf-8').trim().split('\n').filter(Boolean).slice(-50);
        recentLogs = lines.map(l => {
          try { return JSON.parse(l); } catch { return null; }
        }).filter(Boolean);
      }
    } catch {}

    // Compute cost from tokens
    const dailyCost = estimateCost(state.dailyTokens || 0, config.costPer1K);
    const monthlyCost = estimateCost(state.monthlyTokens || 0, config.costPer1K);
    const dailyPct = Math.round(((state.dailyTokens || 0) / (config.dailyTokenCap || 1_000_000)) * 100);
    const monthlyPct = Math.round(((state.monthlyTokens || 0) / (config.monthlyTokenCap || 25_000_000)) * 100);

    // Build sparkline: last 15 log entries with cost/minute
    const sparkData = recentLogs.slice(-15).map((l: any) => l.cost || 0);

    return NextResponse.json({
      ok: true,
      dailyTokens: state.dailyTokens || 0,
      dailyRequests: state.dailyRequests || 0,
      monthlyTokens: state.monthlyTokens || 0,
      dailyCost: Math.round(dailyCost * 100) / 100,
      monthlyCost: Math.round(monthlyCost * 100) / 100,
      dailyCap: config.dailyTokenCap,
      monthlyCap: config.monthlyTokenCap,
      dailyPct: Math.min(dailyPct, 100),
      monthlyPct: Math.min(monthlyPct, 100),
      dailyCostCap: estimateCost(config.dailyTokenCap, config.costPer1K),
      monthlyCostCap: estimateCost(config.monthlyTokenCap, config.costPer1K),
      costPer1K: config.costPer1K,
      sparkData,
      lastReset: state.lastReset || null,
      recentLogs: recentLogs.slice(-10),
    });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e.message }, { status: 500 });
  }
}

function estimateCost(tokens: number, costPer1K: Record<string, number>) {
  // Weighted average across providers
  const rates = Object.values(costPer1K);
  const avgRate = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : costPer1K.default || 0.01;
  return (tokens / 1000) * avgRate;
}
