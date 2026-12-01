// Append-only per-repo history ledger for /retro compounding memory.
// Stored at <git-common-dir>/retro-history.jsonl so it stays private,
// survives across worktrees, and never pollutes git history.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const historyPathFor = (commonDir) =>
  path.join(commonDir, 'retro-history.jsonl');

export function readRetroHistory(commonDir) {
  const file = historyPathFor(commonDir);
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') rows.push(parsed);
    } catch {
      // Skip malformed line rather than breaking /retro.
    }
  }
  return rows;
}

export function snapshotMetrics(report) {
  const slowest = report.stepTimings?.slowest?.[0] ?? null;
  const events = report.scanners?.checkAudit?.events ?? null;
  return {
    commits: report.git?.total ?? 0,
    corrections: report.ownerPrompts?.counts?.correction ?? 0,
    feat: report.git?.types?.feat ?? 0,
    fix: report.git?.types?.fix ?? 0,
    localCiFlakes: events?.flake ?? null,
    localCiGreens: events?.green ?? null,
    localCiReds: events?.red ?? null,
    oversizedScripts: report.scanners?.checkAudit?.oversizedScripts ?? null,
    reverts: report.git?.reverts ?? 0,
    slowestAvgSec: slowest?.avgSec ?? null,
    slowestStep: slowest?.step ?? null,
    worktrees: report.git?.worktreeCount ?? 0,
  };
}

const numDelta = (now, prev) =>
  typeof now === 'number' && typeof prev === 'number'
    ? Math.round((now - prev) * 10) / 10
    : null;

export function summarizeRetroHistory(currentMetrics, history) {
  if (!history.length) {
    return {
      deltas: null,
      lastRunAt: null,
      priorCuts: { deferred: [], dropped: [], executed: [] },
      priorRuns: 0,
    };
  }
  const last = history.at(-1);
  const prev = last.metrics ?? {};
  const deltas = {};
  for (const key of [
    'commits',
    'corrections',
    'localCiGreens',
    'localCiReds',
    'oversizedScripts',
    'slowestAvgSec',
    'worktrees',
  ]) {
    const d = numDelta(currentMetrics[key], prev[key]);
    if (d !== null) deltas[key] = { before: prev[key], delta: d, now: currentMetrics[key] };
  }

  const latestById = new Map();
  for (const run of history) {
    for (const cut of Array.isArray(run.cuts) ? run.cuts : []) {
      if (!cut?.id || !cut?.status) continue;
      latestById.set(cut.id, {
        at: run.at ?? null,
        commit: cut.commit ?? null,
        id: cut.id,
        reason: cut.reason ?? null,
        status: cut.status,
        title: cut.title ?? cut.id,
      });
    }
  }

  const priorCuts = { deferred: [], dropped: [], executed: [] };
  for (const cut of latestById.values()) {
    if (cut.status === 'executed') priorCuts.executed.push(cut);
    else if (cut.status === 'deferred') priorCuts.deferred.push(cut);
    else if (cut.status === 'dropped') priorCuts.dropped.push(cut);
  }

  return {
    deltas,
    lastRunAt: last.at ?? null,
    priorCuts,
    priorRuns: history.length,
  };
}

export function appendRetroHistory(commonDir, entry) {
  const file = historyPathFor(commonDir);
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
  return file;
}

export function recordRetroRun(commonDir, report, cutsJson) {
  let cuts = [];
  if (cutsJson) {
    try {
      const parsed = JSON.parse(cutsJson);
      if (Array.isArray(parsed)) cuts = parsed;
    } catch {
      cuts = [];
    }
  }
  return appendRetroHistory(commonDir, {
    at: report.collectedAt,
    cuts,
    days: report.days,
    metrics: snapshotMetrics(report),
  });
}
