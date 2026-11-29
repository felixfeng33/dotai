#!/usr/bin/env node
// Installed by the sync-pstack skill.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGY_REFUSAL, ask } from './cross.mjs';

const RUN_RE = /^(claude|codex|gemini-api):([^@\s|]+)(?:@(\w+))?$/u;
const SEAT_NAME_RE = /^[\w-]+$/u;
const CLAUDE_SEAT_NOTE = 'You run in plan mode and cannot leave it. Read-only commands work, and expect every write to be refused, a scratch copy included. Prove what a read-only command can prove, and name each probe that needs a write, with its commands, so the lead can run it.';
const usage = 'Usage: node .agents/pstack/seats.mjs --dir <answer dir> (--prompt-file <path> | --prompt <prompt>) [--timeout <seconds>] [--read-dir <dir>]... [--offline] [--effort-root <dir>] <name>=<claude|codex|gemini-api>:<model>[@<effort>][|<fallback runtime>:<model>[@<effort>]]...';

function parseSeat(arg) {
  const eq = arg.indexOf('=');
  if (eq === -1) return null;
  const name = arg.slice(0, eq);
  if (!SEAT_NAME_RE.test(name)) return null;
  const parts = arg.slice(eq + 1).split('|');
  const chain = [];
  for (const part of parts) {
    const match = part.match(RUN_RE);
    if (!match) return null;
    chain.push({ runtime: match[1], model: match[2], effort: match[3] });
  }
  return chain.length > 0 ? { name, chain } : null;
}

function mainCheckout() {
  try {
    return dirname(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return null;
  }
}

export async function main(argv) {
  const seats = [];
  const readDirs = [];
  let dir;
  let prompt;
  let timeout;
  let offline = false;
  let effortRoot;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dir') dir = argv[++index];
    else if (arg === '--prompt-file' || arg === '--prompt') {
      const value = argv[++index];
      if (prompt !== undefined || value === undefined) {
        console.error(`give one prompt, with --prompt-file or --prompt\n${usage}`);
        return 2;
      }
      prompt = arg === '--prompt' ? value : readFileSync(value, 'utf8');
    } else if (arg === '--timeout') timeout = Number(argv[++index]);
    else if (arg === '--offline') offline = true;
    else if (arg === '--effort-root') {
      const value = argv[++index];
      if (value === undefined) {
        console.error(usage);
        return 2;
      }
      effortRoot = resolve(value);
    }
    else if (arg === '--read-dir') {
      const value = argv[++index];
      if (value === undefined) {
        console.error(usage);
        return 2;
      }
      readDirs.push(resolve(value));
    }
    else {
      if (/(?:=|\|)agy:/u.test(arg)) {
        console.error(`${AGY_REFUSAL}\n${usage}`);
        return 2;
      }
      const parsed = parseSeat(arg);
      if (!parsed || seats.some((seat) => seat.name === parsed.name)) {
        console.error(`${parsed ? 'seat name given twice' : 'bad seat'}: ${arg}\n${usage}`);
        return 2;
      }
      seats.push(parsed);
    }
  }
  if (!dir || !prompt?.trim() || seats.length === 0 || !(timeout === undefined || timeout > 0)) {
    console.error(usage);
    return 2;
  }
  mkdirSync(dir, { recursive: true });
  const seatDirs = [...new Set([mainCheckout(), ...readDirs].filter(Boolean))];
  const answers = await Promise.all(
    seats.map(async (seat) => {
      const run = ({ runtime, model, effort }) =>
        ask(runtime, runtime === 'claude' ? `${CLAUDE_SEAT_NOTE}\n\n${prompt}` : prompt, { timeout, model, effort, effortRoot, reach: runtime === 'codex' && !offline, offline, readDirs: runtime === 'claude' ? seatDirs : [] })
          .catch((error) => ({ ok: false, text: error.message }))
          .then((answer) => ({ ...answer, runtime }));
      const tried = [];
      let answer = null;
      let used = seat.chain[0];
      for (const candidate of seat.chain) {
        const res = await run(candidate);
        used = candidate;
        answer = res;
        if (res.ok) break;
        tried.push({ candidate, res });
      }
      const primary = seat.chain[0];
      const fell = answer.ok && tried.length > 0
        ? tried.map(({ candidate, res }) => `fallback: ${used.runtime}:${used.model}${used.effort ? `@${used.effort}` : ''}, after ${candidate.model} failed: ${res.text.split('\n')[0]}\n`).join('')
        : tried.length > 1
          ? tried.slice(0, -1).map(({ candidate, res }) => `tried: ${candidate.runtime}:${candidate.model} failed: ${res.text.split('\n')[0]}\n`).join('')
          : '';
      try {
        writeFileSync(join(dir, `${seat.name}.err`), `${fell}${answer.ok ? '' : `${answer.text}\n`}${answer.refused ? `refused: ${answer.refused}\n` : ''}${answer.seat ? `seat: ${answer.seat}\n` : ''}`);
        writeFileSync(join(dir, `${seat.name}.md`), answer.ok ? `${answer.text}\n` : '');
        return { ...seat, primary, used, tried, ...answer };
      } catch (error) {
        return { ...seat, primary, used, tried, ...answer, ok: false, refused: null, text: error.message };
      }
    }),
  );
  const skipped = (answer) => !answer.ok && (answer.refused || answer.limited || answer.skipped || answer.runtime === 'codex');
  for (const answer of answers) {
    const reason = answer.text.split('\n')[0];
    const outcome = answer.ok ? 'ok' : answer.refused ? `skipped, its provider refused the prompt for ${answer.refused}` : answer.limited ? 'skipped, its usage limit ran out' : skipped(answer) ? `skipped, ${reason}` : `failed, ${reason}`;
    const fell = answer.ok && answer.tried.length > 0 ? `, on its fallback ${answer.used.model} after ${answer.primary.model} failed` : '';
    console.info(`${answer.name}: ${outcome}${fell}${answer.seat ? `, seat: ${answer.seat}` : ''}`);
  }
  return answers.every((answer) => answer.ok || skipped(answer)) && answers.some((answer) => answer.ok) ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
