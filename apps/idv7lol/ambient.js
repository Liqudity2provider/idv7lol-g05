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
 *   a.status()              one line for the app's pages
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

module.exports = { Ambient, slotOf, request, choiceOf, LIGHT, SLOTS };
