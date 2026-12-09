'use strict';
/**
 * ambient.js - the interior ambient light's colour from BMW's own menu, chosen in this app's
 * Settings ("Ambient light"), and every step of it in the log.
 *
 * Only the car's own colour presets, the way BMW's menu sets them: SOME/IP
 * ComfortFunctionIuK.ambientLightInteriorColour with one numbered slot (FARBAUSWAHL_1..12; which
 * colour a number is depends on the car), every other field left "not filled", so brightness and
 * the light's other modes stay as they are. statusAmbientLightInteriorColour says which slot is on.
 * No diagnostic jobs, no coding: the car keeps the colour as if it was picked in its menu.
 * (The same request as cauliflowermossgrape/idrive7-apps "Ambient config" ambient.js, MIT.)
 *
 * The colour is set when the setting is changed (to a colour the car does not show already), not
 * at every start, so a colour picked later in BMW's menu stays.
 *
 *   const a = new Ambient({ signals, log, store });  // signals: the kit's signals.js
 *   a.start();              watch the car's colour (logged; the store gets light.ambient.colour)
 *   a.choose('7' | 'leave') set colour 7, or leave the light as it is
 *   a.put(7)                set colour 7 now, a later put() replacing one not sent yet
 *   a.status()              one line for the app's pages
 *
 * AmbientModes (below) sets a colour per drive mode and can flash the light when the mode
 * changes (Settings: Ambient light in <mode> mode, Flash on a mode change, Flash colour).
 */
const LIGHT = 'de.bmw.infotainment.misc.ComfortFunctionIuK';
const SLOTS = 12;
const UNFILLED = 'SIGNAL_UNBEFUELLT';
/** A request the car has not answered by then is reported, and the next one may go. */
const ANSWER_MS = 8000;

/** statusMenuAmbientePanoramicRoofInteriorLighting: FARBAUSWAHL_n or n -> 1..12, or null. */
function slotOf(raw) {
  const m = /^FARBAUSWAHL_(\d+)$/.exec(String(raw));
  const n = m ? Number(m[1]) : Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= SLOTS ? n : null;
}

/** The ambientLightInteriorColour struct that sets slot n and nothing else. */
function request(n) {
  return {
    controlMenuAmbientePanoramicRoofInteriorLighting: 'FARBAUSWAHL_' + n,
    controlModeAmbientePanoramicRoofInteriorLighting: UNFILLED,
    controlDynamicInteriorLighting: UNFILLED,
    controlDynamicAmbienteInteriorLighting: UNFILLED,
    controlHueInteriorLighting: 4095,
    controlHueValueLayer1IndividualGroup: 255,
    controlHueValueLayer2IndividualGroup: 255,
    controlHueValueLayer3IndividualGroup: 255,
    controlBrightnessValueBrightnessOffsetAmbientePanoramicRoofInteriorLighting: 255,
  };
}

/** The setting's value: a slot 1..12, or null for "leave as it is". */
function choiceOf(v) {
  return v === 'leave' || v === undefined || v === null ? null : slotOf(v);
}

class Ambient {
  constructor(o) {
    this.signals = o.signals;
    this.log = o.log;
    this.store = o.store || null;
    this.now = o.now || Date.now;
    this.watch = null; // the kit's watch result: { available, proxy, error }
    this.slot = null; // what the car shows
    this.raw = null; // the car's last status, for the log once
    this.busy = false;
    this.want = null; // a slot waiting for the request before it
    this.error = null;
    this.lastSet = null; // { n, at, ok }
  }

  start() {
    if (!this.signals || typeof this.signals.watch !== 'function') {
      this.error = 'no SOME/IP here';
      return Promise.resolve();
    }
    this.log.info("ambient: watching the car's ambient light (" + LIGHT + ')');
    return this.signals
      .watch(LIGHT, '1', { statusAmbientLightInteriorColour: (v) => this.colour(v) }, this.log)
      .then(
        (w) => {
          this.watch = w;
          if (w && w.error) {
            this.error = w.error;
            this.log.warn('ambient: cannot reach the ambient light: ' + w.error);
          }
          if (this.want !== null) this.next();
        },
        (e) => {
          this.error = String((e && e.message) || e);
          this.log.warn('ambient: cannot reach the ambient light: ' + this.error);
        },
      );
  }

  /** A status from the car. */
  colour(v) {
    const raw = v && v.statusMenuAmbientePanoramicRoofInteriorLighting;
    if (raw !== this.raw && this.raw === null)
      this.log.info('ambient: first answer from the car: ' + JSON.stringify(v).slice(0, 240));
    this.raw = raw;
    const n = slotOf(raw);
    if (n === null || n === this.slot) return;
    const was = this.slot;
    this.slot = n;
    if (this.store) this.store.set('light.ambient.colour', n, this.now());
    this.log.info(
      'ambient: the car shows colour ' + n + (was === null ? '' : ' (was ' + was + ')'),
    );
  }

  /** The driver picked a colour in Settings ('1'..'12'), or "leave". */
  choose(v) {
    const n = choiceOf(v);
    if (n === null) return;
    if (n === this.slot) {
      this.log.info('ambient: colour ' + n + ' chosen, the car shows it already');
      return;
    }
    this.want = n;
    this.next();
  }

  /** The colour the car shows, or the one it took last if its status has not said so yet. */
  shows() {
    const l = this.lastSet;
    return l && l.ok && this.now() - l.at < 10000 ? l.n : this.slot;
  }

  /** Set colour n now; while a request is under way the last put() waits for it. */
  put(n) {
    if (slotOf(n) === null) return;
    if (!this.busy && this.want === null && n === this.shows()) return;
    this.want = n;
    this.next();
  }

  next() {
    if (this.busy || this.want === null) return;
    const n = this.want;
    const proxy = this.watch && this.watch.proxy;
    if (!proxy) {
      if (this.watch)
        this.log.warn(
          'ambient: colour ' +
            n +
            " not set: the car's ambient light does not answer" +
            (this.error ? ' (' + this.error + ')' : ''),
        );
      return; // (before the watch is up: start() sends it)
    }
    this.want = null;
    this.busy = true;
    const at = this.now();
    this.log.info('ambient: setting colour ' + n + ' (car shows ' + (this.slot || 'unknown') + ')');
    let timer = null;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve('late'), ANSWER_MS);
    });
    Promise.race([
      Promise.resolve().then(() =>
        this.signals.set(proxy, 'ambientLightInteriorColour', request(n)),
      ),
      late,
    ])
      .then(
        (r) => {
          if (r === 'late') {
            this.lastSet = { n, at, ok: false };
            this.log.warn(
              'ambient: colour ' + n + ': no answer from the car in ' + ANSWER_MS / 1000 + ' s',
            );
          } else {
            this.error = null;
            this.lastSet = { n, at, ok: true };
            this.log.info(
              'ambient: colour ' + n + ' taken by the car in ' + (this.now() - at) + ' ms',
            );
          }
        },
        (e) => {
          this.error = String((e && e.message) || e);
          this.lastSet = { n, at, ok: false };
          this.log.warn('ambient: setting colour ' + n + ' refused: ' + this.error);
        },
      )
      .then(() => {
        clearTimeout(timer);
        this.busy = false;
        this.next();
      });
  }

  /** One line for the app's pages. */
  status() {
    if (!this.watch) return this.error ? 'not reachable: ' + this.error : 'not started';
    const shows = this.slot === null ? 'no colour reported yet' : 'colour ' + this.slot;
    const reach = this.watch.available ? 'answers' : 'no answer from the car';
    const last = this.lastSet
      ? '  ·  last set: colour ' + this.lastSet.n + (this.lastSet.ok ? ' (taken)' : ' (failed)')
      : '';
    return shows + '  ·  ' + reach + last + (this.error ? '  ·  ' + this.error : '');
  }
}

/** [drive.mode value, setting key, name] for the colour per drive mode. */
const MODES = [
  ['COMFORT', 'ambientComfort', 'Comfort'],
  ['SPORT', 'ambientSport', 'Sport'],
  ['SPORT_PLUS', 'ambientSportPlus', 'Sport+'],
  ['ECO_PRO', 'ambientEcoPro', 'Eco Pro'],
  ['ADAPTIVE', 'ambientAdaptive', 'Adaptive'],
];
/** A new drive mode counts once it has held this long (the car passes modes on the way). */
const MODE_HOLD_MS = 1500;
/** How long the flash colour and the colour between flashes each stay on. */
const FLASH_MS = 1200;

/**
 * The ambient light following the drive mode: each mode's colour from its setting ("same" =
 * the Ambient light setting), and on a change of mode, if asked, the flash colour 1 or 3 times
 * before the new mode's colour. Nothing is sent while no setting asks for it.
 *
 *   const m = new AmbientModes({ ambient, get: (key) => settings.get(key), log });
 *   m.tick(driveMode, now)      every 250 ms or so, with drive.mode (or null)
 *   m.settingChanged(key, now)  a setting changed: the current mode's colour at once
 */
class AmbientModes {
  constructor(o) {
    this.ambient = o.ambient;
    this.get = o.get;
    this.log = o.log;
    this.mode = null;
    this.pending = null;
    this.since = 0;
    this.steps = []; // { at, n }, in time order
    this.home = null; // the colour the car showed before a mode first changed it
  }

  /**
   * The colour drive mode `mode` asks for: its own setting, else the Ambient light setting, else
   * the colour the car had before the modes changed it; null when none is known.
   */
  colourFor(mode) {
    const row = MODES.filter((m) => m[0] === mode)[0];
    const own = row ? slotOf(this.get(row[1])) : null;
    if (own !== null) return own;
    const base = choiceOf(this.get('ambient'));
    return base !== null ? base : this.home;
  }

  /** Whether any drive mode has a colour of its own. */
  anyOwn() {
    return MODES.some((m) => slotOf(this.get(m[1])) !== null);
  }

  tick(mode, now) {
    while (this.steps.length && this.steps[0].at <= now) this.ambient.put(this.steps.shift().n);
    if (!mode) return;
    if (mode === this.mode) {
      this.pending = null;
      return;
    }
    if (mode !== this.pending || now < this.since) {
      this.pending = mode;
      this.since = now;
    }
    if (this.mode !== null && now - this.since < MODE_HOLD_MS) return; // the first one counts at once
    const was = this.mode;
    this.mode = mode;
    this.pending = null;
    this.changed(was, now);
  }

  changed(was, now) {
    const mode = this.mode;
    const flashes = was === null ? 0 : Number(this.get('ambientFlash')) || 0;
    const anyOwn = this.anyOwn();
    if (!anyOwn && !flashes) return;
    if (this.home === null) this.home = this.ambient.shows();
    const target = anyOwn ? this.colourFor(mode) : null;
    const back = target !== null ? target : this.ambient.shows();
    const flash = slotOf(this.get('ambientFlashColour')) || 1;
    this.steps = [];
    if (flashes && back !== null) {
      for (let i = 0; i < flashes; i++) {
        this.steps.push({ at: now + 2 * i * FLASH_MS, n: flash });
        this.steps.push({ at: now + (2 * i + 1) * FLASH_MS, n: back });
      }
    } else if (target !== null) this.steps.push({ at: now, n: target });
    this.log.info(
      'ambient: drive mode ' +
        (was ? was + ' -> ' : '') +
        mode +
        (flashes && back !== null ? ', flash colour ' + flash + ' x' + flashes : '') +
        (flashes && back === null ? ', no flash: the colour to return to is not known' : '') +
        (target !== null ? ', colour ' + target : ''),
    );
    this.tick(null, now);
  }

  /** A setting changed: what the current drive mode now asks for, at once. */
  settingChanged(key, now) {
    if (!this.mode || !/^ambient(Comfort|Sport|SportPlus|EcoPro|Adaptive)$/.test(String(key)))
      return;
    const own = MODES.filter((m) => m[0] === this.mode)[0];
    if (!own || own[1] !== key) return;
    if (this.home === null) this.home = this.ambient.shows();
    const n = this.colourFor(this.mode);
    if (n === null) return;
    this.steps = [{ at: now, n }];
    this.tick(null, now);
  }
}

module.exports = {
  Ambient,
  AmbientModes,
  slotOf,
  request,
  choiceOf,
  LIGHT,
  SLOTS,
  MODES,
  MODE_HOLD_MS,
  FLASH_MS,
};
