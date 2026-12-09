'use strict';
/**
 * logs.js - the app's own log for the Log page and for a USB stick.
 *
 * The kit writes every log line to <data>/idv7lol.log ("<ISO time> <LEVEL> <text>", kit mgu.js
 * fileLog), and starts again in idv7lol.log.1 past 256 KiB. This module reads the newest lines of
 * those two files for the Log page, and copies them to every stick with an idv7lol folder, into
 * idv7lol/logs/, so the whole log can be read on a computer.
 *
 *   recent(dir, { max, warnOnly })  newest first: [{ time: 'hh:mm:ss', level, text }]
 *   copyToSticks(dir, roots, log)   the log files to idv7lol/logs on the sticks; returns files copied
 */
const fs = require('fs');
const path = require('path');

const FILE = 'idv7lol.log';
const TAIL_BYTES = 64 * 1024;
const LINE_RE = /^\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)\.\d+Z (\w+) (.*)$/;
// lines that come many times a second and say nothing to a reader
const NOISE_RE = /^(loop MAIN|display: \d)/;

/** The last `bytes` of a file as text, from its first whole line; '' when it cannot be read. */
function tail(file, bytes, fsys) {
  const f = fsys || fs;
  let fd = null;
  try {
    fd = f.openSync(file, 'r');
    const size = f.fstatSync(fd).size;
    const n = Math.min(size, bytes);
    const buf = Buffer.alloc(n);
    f.readSync(fd, buf, 0, n, size - n);
    const text = buf.toString('utf8');
    return n < size ? text.slice(text.indexOf('\n') + 1) : text;
  } catch (_e) {
    return '';
  } finally {
    if (fd !== null) {
      try {
        f.closeSync(fd);
      } catch (_e) {
        /* closed */
      }
    }
  }
}

function isWarn(level) {
  return /WARN|ERR|FATAL|PANIC/.test(level);
}

/** The newest log lines, newest first. opts: { max (default 200), warnOnly, fs } */
function recent(dir, opts) {
  const o = opts || {};
  const max = o.max || 200;
  const base = path.join(dir, FILE);
  let text = tail(base, TAIL_BYTES, o.fs);
  if (text.length < TAIL_BYTES / 2) text = tail(base + '.1', TAIL_BYTES / 2, o.fs) + text;
  const out = [];
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    const m = LINE_RE.exec(lines[i]);
    if (!m || NOISE_RE.test(m[3])) continue;
    if (o.warnOnly && !isWarn(m[2])) continue;
    out.push({ time: m[1], level: m[2], text: m[3] });
  }
  return out;
}

/** Folders idv7lol/ on the mounted sticks (as usb_themes.js and drive_recorder.js find them). */
function sticks(roots, fsys) {
  const f = fsys || fs;
  const out = [];
  roots.forEach((root) => {
    let names = [];
    try {
      names = f.readdirSync(root);
    } catch (_e) {
      return;
    }
    names.forEach((n) => {
      // /media/<label>/idv7lol, or /run/media/<user>/<label>/idv7lol
      [path.join(root, n, 'idv7lol')]
        .concat(
          (() => {
            try {
              return f.readdirSync(path.join(root, n)).map((m) => path.join(root, n, m, 'idv7lol'));
            } catch (_e) {
              return [];
            }
          })(),
        )
        .forEach((d) => {
          try {
            if (f.statSync(d).isDirectory() && out.indexOf(d) < 0) out.push(d);
          } catch (_e) {
            /* not a stick of ours */
          }
        });
    });
  });
  return out;
}

/**
 * Copy idv7lol.log and idv7lol.log.1 to <stick>/idv7lol/logs/ on every stick with an idv7lol
 * folder, when they differ in size from the copy there. Returns the number of files copied.
 */
function copyToSticks(dir, roots, log, fsys) {
  const f = fsys || fs;
  const found = sticks(roots, f);
  if (!found.length) return 0;
  let copied = 0;
  found.forEach((stick) => {
    const to = path.join(stick, 'logs');
    [FILE, FILE + '.1'].forEach((name) => {
      const src = path.join(dir, name);
      try {
        const size = f.statSync(src).size;
        const dst = path.join(to, name);
        let there = -1;
        try {
          there = f.statSync(dst).size;
        } catch (_e) {
          /* not copied yet */
        }
        if (there === size) return;
        if (!f.existsSync(to)) f.mkdirSync(to);
        f.writeFileSync(dst, f.readFileSync(src));
        copied++;
      } catch (e) {
        if (e && e.code === 'ENOENT' && name !== FILE) return; // no older log yet
        if (log) log.warn('log to USB: ' + (e && e.message));
      }
    });
  });
  return copied;
}

module.exports = { FILE, recent, copyToSticks, sticks, isWarn };
