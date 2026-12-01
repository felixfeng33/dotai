import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  classifyPrompt,
  cleanUserText,
  collectOwnerPrompts,
  collectRetro,
  extractPromptsFromJsonl,
  summarizeGitLog,
} from './collect.mjs';
import { appendRetroHistory } from './history.mjs';

test('cleanUserText and classifyPrompt strip wrappers and separate corrections, approvals, and automated prompts', () => {
  const wrapped = `<USER_REQUEST>
<t3_code_instructions>
## Long harness rules
</t3_code_instructions>
<user_request>
why did dispatch run stale code again?
</user_request><runtime_info>Antigravity</runtime_info>
</USER_REQUEST>`;
  assert.equal(cleanUserText(wrapped), 'why did dispatch run stale code again?');
  assert.equal(classifyPrompt(cleanUserText(wrapped)), 'correction');

  assert.equal(classifyPrompt('go'), 'approval');
  assert.equal(classifyPrompt('ok $retro again'), 'approval');
  assert.equal(classifyPrompt('/retro'), 'approval');
  assert.equal(classifyPrompt('Run `verdict pricing-launch` per `.agents/playbooks/verdict.md`.'), 'automated');
  assert.equal(classifyPrompt('Delegated task node:delegated-task:abc finished'), 'automated');
  assert.equal(classifyPrompt('[T3 Code: the agent in T3 thread "mcp:1" sent this message, not the user.] SLOT_FREE'), 'automated');
  assert.equal(classifyPrompt('<t3_code_instructions> truncated prefix'), 'automated');
  assert.equal(classifyPrompt('add a dark mode toggle to settings'), 'request');
});

test('extractPromptsFromJsonl extracts human prompts across Antigravity, Claude, and Codex formats and respects sinceMs', () => {
  const now = Date.parse('2026-12-01T18:00:00Z');
  const sinceMs = Date.parse('2026-12-01T00:00:00Z');

  const agy = [
    JSON.stringify({
      content: '<USER_REQUEST>\nold prompt should drop\n</USER_REQUEST>',
      created_at: '2026-11-20T10:00:00Z',
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
    }),
    JSON.stringify({
      content: '<USER_REQUEST>\nRun `verdict ui` per `.agents/playbooks/verdict.md`.\n</USER_REQUEST>',
      created_at: '2026-12-01T12:00:00Z',
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
    }),
    JSON.stringify({
      content: '<USER_REQUEST>\nstill broken, clean all stale paths\n</USER_REQUEST>',
      created_at: '2026-12-01T15:00:00Z',
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
    }),
  ].join('\n');

  const agyOut = extractPromptsFromJsonl(agy, { runtime: 'antigravity', sinceMs });
  assert.equal(agyOut.length, 1);
  assert.equal(agyOut[0].kind, 'correction');
  assert.equal(agyOut[0].text, 'still broken, clean all stale paths');

  const claude = [
    JSON.stringify({ isMeta: true, message: { content: 'meta' }, timestamp: '2026-12-01T14:00:00Z', type: 'user' }),
    JSON.stringify({ message: { content: [{ text: 'build a new retro skill', type: 'text' }] }, timestamp: '2026-12-01T14:30:00Z', type: 'user' }),
  ].join('\n');
  const claudeOut = extractPromptsFromJsonl(claude, { runtime: 'claude', sinceMs });
  assert.equal(claudeOut.length, 1);
  assert.equal(claudeOut[0].kind, 'request');

  const codex = JSON.stringify({
    payload: { message: 'fix duplicate workers again', type: 'user_message' },
    timestamp: new Date(now).toISOString(),
    type: 'event_msg',
  });
  const codexOut = extractPromptsFromJsonl(codex, { runtime: 'codex', sinceMs });
  assert.equal(codexOut.length, 1);
  assert.equal(codexOut[0].kind, 'correction');
});

test('summarizeGitLog counts conventional commit types, reverts, and hot areas', () => {
  const log = [
    'aaa1111 feat(ui): add toolbar shortcut',
    'bbb2222 fix(sync): guard null anchor',
    'ccc3333 fix(sync): retry failed lease',
    'ddd4444 Revert "feat(ui): bad toggle"',
    'eee5555 chore(tooling): bump pin',
  ].join('\n');
  const numstat = [
    '10\t2\tpackages/core/src/sync.ts',
    '5\t1\tpackages/core/src/lease.ts',
    '3\t0\tapps/www/src/toolbar.tsx',
  ].join('\n');
  const summary = summarizeGitLog(log, numstat);
  assert.equal(summary.total, 5);
  assert.equal(summary.reverts, 1);
  assert.deepEqual(summary.types, { chore: 1, feat: 1, fix: 2, other: 1 });
  assert.deepEqual(summary.hotAreas[0], { area: 'packages/core', touches: 2 });
});

test('collectRetro runs end-to-end on a minimal repo with transcripts, timings, and launch agents', (t) => {
  const base = mkdtempSync(path.join(tmpdir(), 'ustack-retro-'));
  t.after(() => rmSync(base, { force: true, recursive: true }));

  const repo = path.join(base, 'demo-app');
  const fakeHome = path.join(base, 'home');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(path.join(repo, 'index.js'), 'export const x = 1;\n');
  execFileSync('git', ['add', 'index.js'], { cwd: repo });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'feat(core): init'],
    { cwd: repo }
  );

  // Seed check-steps timing log in .git common dir.
  writeFileSync(
    path.join(repo, '.git/plate-check-steps.jsonl'),
    [
      JSON.stringify({ at: new Date().toISOString(), exit: 0, seconds: 12.4, step: 'typecheck' }),
      JSON.stringify({ at: new Date().toISOString(), exit: 1, seconds: 42.1, step: 'browser' }),
    ].join('\n') + '\n'
  );

  // Seed a matching Antigravity transcript under fakeHome.
  const txDir = path.join(fakeHome, '.gemini/antigravity/brain/conv-1/.system_generated/logs');
  mkdirSync(txDir, { recursive: true });
  writeFileSync(
    path.join(txDir, 'transcript.jsonl'),
    [
      JSON.stringify({ cwd: repo, type: 'SESSION_INIT' }),
      JSON.stringify({
        content: '<USER_REQUEST>\nwhy is browser test still failing?\n</USER_REQUEST>',
        created_at: new Date().toISOString(),
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
      }),
    ].join('\n') + '\n'
  );

  const prompts = collectOwnerPrompts(repo, {
    home: fakeHome,
    sinceMs: Date.now() - 86_400_000,
  });
  assert.equal(prompts.matchedTranscripts, 1);
  assert.equal(prompts.counts.correction, 1);

  const report = collectRetro(repo, {
    days: 3,
    home: fakeHome,
    includeExternal: false,
    includeScanners: false,
  });
  assert.equal(report.git.total, 1);
  assert.equal(report.git.types.feat, 1);
  assert.equal(report.ownerPrompts.counts.correction, 1);
  assert.equal(report.stepTimings.slowest[0].step, 'browser');
  assert.equal(report.stepTimings.mostFailing[0].step, 'browser');
  assert.equal(report.history.priorRuns, 0);

  // Recording a prior retro run populates deltas and priorCuts on the next run.
  appendRetroHistory(path.join(repo, '.git'), {
    at: '2026-11-30T10:00:00.000Z',
    cuts: [
      { commit: 'abc123', id: 'cut-1', status: 'executed', title: 'Cut 1' },
      { id: 'cut-2', reason: 'not needed', status: 'dropped', title: 'Cut 2' },
    ],
    days: 3,
    metrics: { commits: 5, corrections: 4, worktrees: 10 },
  });
  const second = collectRetro(repo, {
    days: 3,
    home: fakeHome,
    includeExternal: false,
    includeScanners: false,
  });
  assert.equal(second.history.priorRuns, 1);
  assert.equal(second.history.deltas.corrections.delta, -3);
  assert.equal(second.history.deltas.worktrees.delta, -9);
  assert.equal(second.history.priorCuts.executed[0].id, 'cut-1');
  assert.equal(second.history.priorCuts.dropped[0].id, 'cut-2');
});
