import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const logs = require('./logs.js') as {
  FILE: string;
  recent(
    dir: string,
    o?: { max?: number; warnOnly?: boolean },
  ): Array<{ time: string; level: string; text: string }>;
  copyToSticks(dir: string, roots: string[], log?: unknown): number;
};

const line = (t: string, level: string, text: string) => `2026-12-09T${t}.000Z ${level} ${text}\n`;

describe('logs', () => {
  it('reads the newest lines first, older file after, noise and stack lines left out', () => {
    const dir = mkdtempSync(join(tmpdir(), 'idv7lol-log-'));
    writeFileSync(join(dir, logs.FILE + '.1'), line('08:00:00', 'INFO', 'older run'));
    writeFileSync(
      join(dir, logs.FILE),
      line('09:00:00', 'INFO', 'started') +
        '    at someStack (x.js:1:1)\n' +
        line('09:00:01', 'INFO', 'loop MAIN 60 fps') +
        line('09:00:02', 'WARN', 'service de.bmw.body.Light: not available'),
    );
    const all = logs.recent(dir);
    expect(all.map((l) => l.text)).toEqual([
      'service de.bmw.body.Light: not available',
      'started',
      'older run',
    ]);
    expect(all[0]).toMatchObject({ time: '09:00:02', level: 'WARN' });
    expect(logs.recent(dir, { warnOnly: true }).map((l) => l.level)).toEqual(['WARN']);
    expect(logs.recent(dir, { max: 1 })).toHaveLength(1);
  });

  it('has nothing to show without a log', () => {
    expect(logs.recent(mkdtempSync(join(tmpdir(), 'idv7lol-log-')))).toEqual([]);
  });

  it('copies the log to sticks with an idv7lol folder, again only when it grew', () => {
    const dir = mkdtempSync(join(tmpdir(), 'idv7lol-log-'));
    writeFileSync(join(dir, logs.FILE), line('09:00:00', 'INFO', 'a'));
    const media = mkdtempSync(join(tmpdir(), 'idv7lol-media-'));
    mkdirSync(join(media, 'STICK', 'idv7lol'), { recursive: true });
    mkdirSync(join(media, 'OTHER'), { recursive: true });
    expect(logs.copyToSticks(dir, [media])).toBe(1);
    expect(readFileSync(join(media, 'STICK', 'idv7lol', 'logs', logs.FILE), 'utf8')).toContain(
      ' a',
    );
    expect(logs.copyToSticks(dir, [media])).toBe(0);
    appendFileSync(join(dir, logs.FILE), line('09:00:01', 'INFO', 'b'));
    expect(logs.copyToSticks(dir, [media])).toBe(1);
  });
});
