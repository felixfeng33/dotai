import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { auditRepo } from './audit.mjs';

const write = (root, rel, content) => {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
};

test('auditRepo reports landing, hooks, scripts, baselines, and events', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'check-audit-'));
  try {
    write(
      root,
      '.agents/pstack.json',
      JSON.stringify({
        landChecks: ['node tooling/scripts/used.mjs land'],
        generated: [
          { command: 'pnpm gen:a', paths: ['a.ts'], always: true },
          { command: 'pnpm gen:b', paths: ['b.ts'] },
        ],
      })
    );
    write(
      root,
      'tooling/scripts/check.mjs',
      'const steps = [{ name: "a", land: true }, { name: "b", land: true }, { name: "c", audit: true }, { name: "d", optIn: "--audit" }];\n'
    );
    write(root, 'tooling/scripts/used.mjs', 'console.log("ok");\n');
    write(root, 'tooling/scripts/pkg-used.mjs', 'console.log("pkg");\n');
    write(root, 'tooling/scripts/app-used.mjs', 'console.log("app");\n');
    write(root, 'tooling/scripts/dead.sh', '#!/bin/sh\necho dead\n');
    write(
      root,
      'packages/core/package.json',
      JSON.stringify({ scripts: { build: 'node ../../tooling/scripts/pkg-used.mjs' } })
    );
    write(
      root,
      'apps/web/tests/setup.ts',
      "import '../../../tooling/scripts/app-used.mjs';\n"
    );
    write(
      root,
      'tooling/scripts/orphan.mjs',
      `${'// line\n'.repeat(610)}const SERVER = /Claude\\.app\\/Contents\\/Helpers\\/disclaimer/;\n`
    );
    write(
      root,
      '.agents/hooks.json',
      JSON.stringify({
        hooks: {
          PreToolUse: [{ command: 'node tooling/scripts/used.mjs' }],
          Stop: [
            { command: 'node tooling/scripts/missing.mjs' },
            { command: 'D="$HOME/.agents/skills/pstack-doctor/scripts/doctor.mjs"; node "$D"' },
          ],
        },
      })
    );
    write(
      root,
      '.codex/hooks.json',
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ command: 'node tooling/scripts/used.mjs' }] }],
        },
      })
    );
    write(
      root,
      'tooling/scripts/demo-baseline.json',
      JSON.stringify(Array.from({ length: 105 }, (_, i) => `f-${i}`))
    );
    write(
      root,
      'tooling/scripts/nested-baseline.json',
      JSON.stringify({
        'rule/a': {
          'packages/a.ts': Array.from({ length: 60 }, (_, i) => `a-${i}`),
          'packages/b.ts': Array.from({ length: 55 }, (_, i) => `b-${i}`),
        },
      })
    );
    const now = Date.parse('2026-12-01T12:00:00Z');
    write(
      root,
      'events.jsonl',
      [
        JSON.stringify({ at: '2026-11-30T10:00:00Z', kind: 'green' }),
        JSON.stringify({ at: '2026-11-30T11:00:00Z', kind: 'red', step: 'lint' }),
        JSON.stringify({ at: '2026-11-30T12:00:00Z', kind: 'flake', step: 'lint' }),
        JSON.stringify({ at: '2026-10-01T10:00:00Z', kind: 'red', step: 'old' }),
      ].join('\n')
    );

    const result = auditRepo(root, {
      eventsPath: path.join(root, 'events.jsonl'),
      nowMs: now,
    });

    assert.equal(result.landing.landChecks.length, 1);
    assert.equal(result.landing.landSteps, 2);
    assert.equal(result.landing.auditSteps, 2);
    assert.equal(result.landing.alwaysGenerated.length, 1);
    assert.equal(result.landing.largeBaselines.length, 2);
    assert.equal(
      result.landing.largeBaselines.find((b) => b.path === 'tooling/scripts/nested-baseline.json')
        ?.entries,
      115
    );
    const orphanPaths = result.scripts.orphans.map((o) => o.path);
    assert.equal(orphanPaths.includes('tooling/scripts/orphan.mjs'), true);
    assert.equal(orphanPaths.includes('tooling/scripts/dead.sh'), true);
    assert.equal(orphanPaths.includes('tooling/scripts/pkg-used.mjs'), false);
    assert.equal(orphanPaths.includes('tooling/scripts/app-used.mjs'), false);
    assert.equal(result.scripts.oversized[0].path, 'tooling/scripts/orphan.mjs');
    assert.equal(result.scripts.retired[0].path, 'tooling/scripts/orphan.mjs');
    assert.equal(result.hooks.missingScripts.length, 1);
    assert.equal(result.hooks.missingScripts[0].ref, 'tooling/scripts/missing.mjs');
    assert.deepEqual(result.hooks.parityGaps, [
      { file: '.codex/hooks.json', missingEvent: 'PreToolUse', runtime: 'codex' },
    ]);
    assert.deepEqual(result.events.counts, { flake: 1, green: 1, other: 0, red: 1 });
    assert.deepEqual(result.events.topFailingSteps, [{ count: 2, step: 'lint' }]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
