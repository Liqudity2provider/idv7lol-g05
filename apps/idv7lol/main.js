'use strict';
/**
 * idv7lol - your own layout on the whole instrument cluster of a BMW iDrive 7 (MGU) car.
 *
 * The app runs on the head unit (Node 8). It reads the car's signals
 * (vehicle.js), loads a theme compiled by the idv7lol Studio / theme
 * compiler (theme_<id>.js) and draws it through the cluster-render service
 * (engine.js). Its own page on the central display (page.js) shows the
 * themes, the car's data and diagnostics; everything else is in the Settings
 * the kit builds from app.json. With "Online store" on, its Store tab offers
 * the themes of idv7lol.com (store.js), while the car is parked.
 *
 * Safety: off by default. The layout exists only while "Show on the
 * cluster" is on AND car data is live; it is dropped (and the factory
 * cluster returns) when either stops, when the app stops or when the
 * render service dies. The factory telltales and pop-ups stay on top:
 * the panel target sits below them. Nothing is written to the vehicle.
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const { ClusterRender } = require('./cluster_render_client');
const { ClusterEngine, STRIP_Y, SETTLE_MS } = require('./engine');
const { startVehicle } = require('./vehicle');
const tz = require('./tz');
const index = require('./themes_index');
const SHADERS = require('./shaders');
const { ThemeLibrary, UsbWatcher, PREFIX } = require('./usb_themes');
const { unitGroups, applyUnits } = require('./units');
const themeOptions = require('./options');
const { Store } = require('./store');
const net = require('./net');
const STORE_KEYS = require('./store_keys');
const qr = require('./kit/qr');
const thumbs = require('./thumbs');
const driveThemes = require('./drive_themes');
const checkControl = require('./check_control');
const { DriveRecorder } = require('./drive_recorder');
const logs = require('./logs');
const { Ambient, AmbientModes } = require('./ambient');

const G = require('./kit/gauges');
const { getLanguage, t: translate } = require('./kit/i18n');
const page = require('./page');

const W = page.W,
  H = page.H;
const APP_ID = 'idv7lol';
const formatLabel = getLanguage() === 'zh-CN' ? translate : page.ascii;
const STORE_TAB = page.MODERN_TABS.indexOf('Store');
const DATA_TAB = page.MODERN_TABS.indexOf('Data');
const LOG_TAB = page.MODERN_TABS.indexOf('Log');
/** The Log page among the text pages (page.textPage n). */
const LOG_PAGE = LOG_TAB - page.TEXT_TABS_FROM;
// the store looks for the catalog, then for themes sent from a phone, this often while it shows
const STORE_LOOK_MS = 15000;
// and for the catalog again once the one on show is this old (half a minute when the tab opens)
const STORE_CATALOG_MS = 5 * 60 * 1000;
const drawLabel = page.labels(formatLabel);

function loadFonts(theme) {
  const fonts = {};
  theme.fonts.forEach((fam) => {
    const metrics = require('./font_' + fam);
    const pixels = fs.readFileSync(path.join(__dirname, 'font_' + fam + '.wad'));
    fonts[fam] = { metrics, pixels };
  });
  return fonts;
}

/** A bundled theme by id, or one installed from USB by its "usb:<id>" key. */
function loadTheme(key, library) {
  if (library && String(key).indexOf(PREFIX) === 0) {
    const got = library.load(key);
    return { key, theme: got.theme, fonts: loadFonts(got.theme), imageDir: got.imageDir };
  }
  const entry = index.themes.find((t) => t.id === key) || index.themes[0];
  if (!entry) throw new Error('no themes bundled');
  const theme = require('./' + entry.module);
  return { key: entry.id, theme, fonts: loadFonts(theme), imageDir: __dirname };
}

mgu.run({
  async start(ctx) {
    const { ui, settings, log } = ctx;
    const version = (ctx.spec && ctx.spec.version) || '0.0.0';
    log.info(
      'idv7lol ' + version + ' starting; themes: ' + index.themes.map((t) => t.id).join(', '),
    );

    const showing = () => settings.get('show') === 'on';
    // Stop all (the kit's settings, in any app): the cluster goes back to the car until it ends
    let stopAll = false;
    if (ctx.onPanic)
      ctx.onPanic((on) => {
        stopAll = !!on;
      });
    // the Time zone setting (daylight saving included, tz.js); 'offset' uses the fixed Clock offset
    const utcOffset = () =>
      tz.offsetMinutes(
        settings.get('timeZone'),
        Date.now(),
        Number(settings.get('utcOffset')) || 0,
      );
    // BMW's Check Control pop-ups: their area is kept free while one shows (check_control.js)
    const ccWindow = new checkControl.CheckControlWindow();
    const vehicle = startVehicle(ctx, {
      redline: 7000,
      onCheckControl: (v) => ccWindow.feed(v, Date.now()),
    });

    // Settings > Ambient light: one of BMW's own colours, set when the setting changes (ambient.js)
    const ambient = new Ambient({ signals: ctx.signals, log, store: vehicle.store });
    ambient.start().catch((e) => log.warn('ambient: ' + e));
    // ... and a colour per drive mode, with a flash on a change of mode (Settings)
    const ambientModes = new AmbientModes({ ambient, get: (k) => settings.get(k), log });

    const library = new ThemeLibrary({ dataDir: ctx.dataDir || process.cwd(), log });
    const themeKeys = () => index.themes.map((t) => t.id).concat(library.list().map((t) => t.key));
    // The cluster's theme is the setting "clusterTheme". It was "theme", which is the kit's own
    // key for the colours of this page: a theme chosen under the old name is carried over once.
    const THEME = 'clusterTheme';
    if (settings.get('_clusterThemeMoved') !== 1) {
      const old = settings.get('theme');
      const item = settings.item(THEME);
      if (
        typeof old === 'string' &&
        item &&
        settings.get(THEME) === item.default &&
        old !== item.default &&
        themeKeys().indexOf(old) >= 0
      )
        settings.set(THEME, old);
      settings.set('_clusterThemeMoved', 1);
    }
    let current;
    try {
      current = loadTheme(settings.get(THEME), library);
    } catch (e) {
      log.warn('theme ' + settings.get(THEME) + ' failed, using the first bundled one: ' + e);
      current = loadTheme(index.themes[0].id);
    }
    // A theme per drive mode and "Try 10 s" (drive_themes.js): followChoice() below loads what
    // they say into `current`; with BMW original for the mode the layout stays off.
    const modeFilter = new driveThemes.ModeFilter();
    const preview = new driveThemes.Preview();
    let choice = { key: current.key, mode: null, factory: false, from: 'theme' };
    let loadError = ''; // why the theme wanted could not be loaded, for the page
    let failedKey = null; // that theme: not tried again until a setting changes
    let tryNote = ''; // why "Try 10 s" did nothing, or ended early
    let usbNote = '';
    // '' or why a theme from a stick could not be saved here (Status page)
    let storage = library.storage();
    if (storage) log.warn('usb: ' + storage);
    const paletteId = () => {
      const manual = settings.get('palette');
      const sel = current.theme.paletteSelection;
      if (manual && manual !== 'auto' && sel.allowManual && current.theme.palettes[manual])
        return manual;
      const mode = vehicle.store.get('drive.mode');
      if (
        mode &&
        mode.valid &&
        sel.byDriveMode[mode.value] &&
        current.theme.palettes[sel.byDriveMode[mode.value]]
      )
        return sel.byDriveMode[mode.value];
      return sel.default;
    };

    // Units: the Units setting, or with Auto the car's own (its board computer names them a
    // little after the start, so what it said last time is kept for the next start).
    const carUnits = () => {
      const now = vehicle.carUnits();
      if (now) {
        const text = now.speed + ',' + (now.consumption || '');
        if (settings.get('_carUnits') !== text) settings.set('_carUnits', text);
        return now;
      }
      const kept = String(settings.get('_carUnits') || '').split(',');
      return kept[0] ? { speed: kept[0], consumption: kept[1] || null } : null;
    };
    const groups = () => unitGroups(settings.get('units') || 'auto', carUnits());
    /**
     * The theme on show in the driver's units (the theme's own pieces where it has no others),
     * with the options the driver chose inside it (options.js).
     */
    const themeShown = () =>
      themeOptions.applyOptions(
        applyUnits(current.theme, groups()),
        themeOptions.choicesFor(settings, current.key, current.theme),
        groups(),
      );

    const client = new ClusterRender(APP_ID);
    const engine = new ClusterEngine({
      client,
      log,
      target: 'panel',
      theme: themeShown(),
      fonts: current.fonts,
      paletteId,
      // on with Show unless BMW original is chosen for the drive mode; a theme on trial always
      enabled: () =>
        !stopAll && (preview.active(Date.now()) !== null || (showing() && !choice.factory)),
      live: vehicle.live,
      signals: vehicle.store,
      loadImage: (img) => fs.readFileSync(path.join(current.imageDir, img.file)),
      sweep: () => settings.get('sweep') !== 'off',
      // a theme's map window shows the map another app draws, unless switched off
      map: () => settings.get('map') !== 'off',
      // plain lines of text as the renderer's text layers, where it has them (cluster-render 0.8.11)
      textLayers: () => settings.get('textLayers') === 'on',
      utcOffsetMinutes: utcOffset,
      // The layout ends above the cluster's own bottom strip unless the setting says otherwise:
      // drawn over it, some KOMBIs leave black boxes until the head unit restarts (issue #7).
      stripY: () => (settings.get('bottomStrip') === 'layout' ? null : STRIP_Y),
      hold: vehicle.hold,
      settleMs: SETTLE_MS,
    });
    client.on('ready', () =>
      log.info('cluster-render connected: ' + client.backend + ' ' + client.targets),
    );
    client.on('disconnected', () => log.warn('cluster-render disconnected'));
    client.on('budget', (cap, max, reason) =>
      log.info(
        'upload budget ' + cap + ' / ' + max + ' KB/s' + (reason ? ' (' + reason + ')' : ''),
      ),
    );
    client.connect();
    engine.start();
    setupThemeOptions();
    /**
     * "Theme options" at the bottom of Settings, where the kit draws its own rows: the options of
     * the theme on show (options.js). A change draws the layout again once, as units do.
     */
    function setupThemeOptions() {
      if (!ctx.settingsRow) return;
      const sheet = require('./kit/sheet');
      const optionSettings = themeOptions.sheetSettings({
        settings,
        current: () => current,
        changed: () => {
          log.info(
            'theme options: ' +
              JSON.stringify(themeOptions.choicesFor(settings, current.key, current.theme)),
          );
          engine.setTheme(themeShown(), current.fonts);
          redraw();
        },
      });
      ctx.settingsRow({
        label: 'Theme options',
        value: () =>
          themeOptions.summary(
            current.theme,
            themeOptions.choicesFor(settings, current.key, current.theme),
          ),
        open: () =>
          themeOptions.optionsOf(current.theme).length
            ? sheet.listSheet(optionSettings, 'Theme options')
            : null,
      });
    }
    /**
     * A theme key the app has (bundled or from USB). Asked several times a second, so the USB
     * themes' list (read from disk) is taken again at most every 5 s.
     */
    let usbKeys = null;
    let usbKeysAt = 0;
    const knownKey = (k) => {
      if (typeof k !== 'string') return false;
      if (index.themes.some((t) => t.id === k)) return true;
      if (k.indexOf(PREFIX) !== 0) return false;
      const now = Date.now();
      if (!usbKeys || now - usbKeysAt > 5000 || now < usbKeysAt) {
        usbKeys = library.list().map((t) => t.key);
        usbKeysAt = now;
      }
      return usbKeys.indexOf(k) >= 0;
    };
    /** The Theme setting's theme: the one the Themes tab shows and steps from. */
    const pickedKey = () => (knownKey(settings.get(THEME)) ? settings.get(THEME) : current.key);
    /**
     * The theme the cluster should have now: the one on trial, else the drive mode's (after its
     * hysteresis), else the Theme setting's. Loaded into `current` when it differs; a theme that
     * fails to load leaves the last one and says so on the page.
     */
    function followChoice() {
      const now = Date.now();
      const m = vehicle.store.get('drive.mode');
      const mode = modeFilter.update(m && m.valid ? m.value : null, now);
      choice = driveThemes.choose(settings, mode, pickedKey(), knownKey);
      const trying = preview.active(now);
      const want = trying !== null ? trying : choice.key;
      if (want === null || want === current.key) {
        if (want === current.key) loadError = '';
        return;
      }
      if (want === failedKey) return;
      try {
        const next = loadTheme(want, library);
        if (next.key !== want) throw new Error('not in the app');
        current = next;
        loadError = '';
        engine.setTheme(themeShown(), current.fonts);
        log.info(
          'theme: ' +
            current.theme.id +
            (trying !== null
              ? ' (on trial)'
              : choice.from === 'mode'
                ? ' (' + driveThemes.modeName(mode) + ' mode)'
                : ''),
        );
      } catch (e) {
        failedKey = want;
        loadError =
          want + ' could not be loaded (' + e.message + '); ' + current.theme.name + ' shows.';
        log.warn('theme load failed: ' + want + ': ' + e);
      }
    }
    /** "Try 10 s": the Themes tab's theme on the cluster for 10 s, only while parked. */
    function tryTheme() {
      const now = Date.now();
      if (preview.active(now) !== null) {
        preview.stop();
        tryNote = '';
      } else if (!driveThemes.parkedOf(vehicle.store)) {
        tryNote = 'Try works only while parked: in P or with the parking brake on.';
      } else {
        preview.start(pickedKey(), now);
        tryNote = '';
        log.info('trying ' + pickedKey() + ' for 10 s');
      }
      followChoice();
      return show();
    }
    // The cut-out over the Check Control pop-ups' area (cluster-render 0.8.15 or newer).
    let cutOpen = false;
    const followCheckControl = () => {
      const want = settings.get('checkControl') !== 'off' && ccWindow.tick(Date.now());
      if (want === cutOpen) return;
      cutOpen = want;
      client.cutout('panel', want ? checkControl.WINDOW : null, checkControl.CUTOUT_ID);
      log.info(
        'check control window ' +
          (want ? 'open (' + ccWindow.why + ')' : 'closed') +
          (client.cuts ? '' : '; this cluster-render takes no cut-outs'),
      );
    };
    followChoice();
    setInterval(() => {
      // a car that stops being parked ends a trial at once
      if (preview.active(Date.now()) !== null && !driveThemes.parkedOf(vehicle.store)) {
        preview.stop();
        tryNote = 'The trial ended: the car is no longer parked.';
      }
      followChoice();
      followCheckControl();
      // the light follows the car's own drive mode only: never demo data
      const dm = vehicle.store.get('drive.mode');
      const real = vehicle.live() && !vehicle.car.data().demo;
      ambientModes.tick(real && dm && dm.valid ? dm.value : null, Date.now());
    }, 250);

    // "Record drives": the signals to a recording the Studio replays (drive_recorder.js)
    const recorder = new DriveRecorder({ dataDir: ctx.dataDir || process.cwd(), log });
    const recordOn = () =>
      settings.get('recordDrive') === 'on' && vehicle.live() && !vehicle.car.data().demo;
    setInterval(() => recorder.tick(vehicle.store, Date.now(), recordOn()), 100);
    setInterval(() => recorder.copyToSticks(), 30000);
    // the whole log to idv7lol/logs on a stick with an idv7lol folder (logs.js), for a computer
    const logDir = ctx.dataDir || process.cwd();
    setInterval(() => logs.copyToSticks(logDir, ['/media', '/run/media'], log), 30000);
    let logFrom = 0; // Log page: the first line shown, 0 = the newest
    const logWarnOnly = () => settings.get('logFilter') === 'warn';
    const logSize = () => {
      try {
        return fs.statSync(path.join(logDir, logs.FILE)).size;
      } catch (_e) {
        return 0;
      }
    };

    let unitsShown = groups().join(',');
    /** Draw the layout again when the units changed, and only then: a rebuild flashes the cluster. */
    const followUnits = () => {
      const now = groups().join(',');
      if (now === unitsShown) return;
      unitsShown = now;
      log.info('units: ' + (now || 'as drawn'));
      engine.setTheme(themeShown(), current.fonts);
    };
    setInterval(() => {
      if (engine.shown) client.status();
      followUnits();
    }, 5000);

    /* ---------- the app's own page (drawing in page.js) ---------- */
    // "modern": tabs with the themes' sketches and the car's data, then the four text pages.
    // "classic": the four text pages alone, as the app was before.
    const classic = () => settings.get('interface') === 'classic';
    let tab = 0; // modern: index into page.MODERN_TABS
    let textPageNo = 0; // classic: 0 status, 1 signals, 2 renderer, 3 about
    let drawn = null; // what the last frame showed: the page is drawn again only when it changes
    let dragX = 0; // Themes tab: how far a finger has pulled the sketches sideways (page px)
    let touchDown = null; // where that finger went down
    let dragBusy = false; // a frame of that pull is being drawn
    const redraw = () => {
      drawn = null;
    };

    // A theme's data for its sketch, without its fonts and pictures (kept: the page shows three).
    const sketches = {};
    const sketchOf = (key) => {
      if (key === current.key) return current.theme;
      if (!sketches[key]) {
        try {
          if (String(key).indexOf(PREFIX) === 0) sketches[key] = library.load(key).theme;
          else {
            const entry = index.themes.find((t) => t.id === key);
            sketches[key] = entry ? require('./' + entry.module) : null;
          }
        } catch (e) {
          log.warn('sketch of ' + key + ': ' + e);
          sketches[key] = null;
        }
      }
      return sketches[key];
    };
    // The bundled themes' pictures (thumbs.js); a theme without one shows its sketch.
    const pictures = thumbs.library(__dirname, log);
    const pictureOf = (key) => {
      const entry = index.themes.find((t) => t.id === key);
      return entry && entry.thumb ? pictures.get(entry.thumb) : null;
    };
    const forgetUsbSketches = () => {
      usbKeys = null; // the USB themes changed: knownKey reads them again
      Object.keys(sketches).forEach((k) => {
        if (k.indexOf(PREFIX) === 0) delete sketches[k];
      });
    };

    const stateNow = () => {
      const st = engine.status();
      const vs = vehicle.status();
      const now = Date.now();
      const trying = preview.active(now);
      const waiting = modeFilter.waiting(now);
      const after = waiting
        ? driveThemes.choose(settings, waiting.mode, pickedKey(), knownKey)
        : null;
      return page.stateOf({
        showing: showing(),
        connected: st.connected,
        failed: st.failed,
        shown: st.shown,
        hold: vehicle.hold(),
        live: vehicle.live(),
        demo: vs.demo,
        theme: current.theme.name,
        palette: st.palette,
        stopAll,
        factory: choice.factory ? driveThemes.modeName(choice.mode) : null,
        trying: trying !== null ? current.theme.name : null,
        tryLeft: preview.left(now),
        loadError,
        // a mode about to count that changes what the cluster shows
        waiting:
          after && (after.key !== choice.key || after.factory !== choice.factory)
            ? { mode: driveThemes.modeName(waiting.mode), inS: Math.ceil(waiting.inMs / 1000) }
            : null,
      });
    };
    const text = (id) => {
      const s = vehicle.store.get(id);
      return s && s.value !== undefined && s.value !== null ? String(s.value) : '';
    };

    function removeUsbTheme() {
      if (current.key.indexOf(PREFIX) !== 0) {
        usbNote = 'Only themes installed from USB can be removed. This one is built in.';
        return;
      }
      const name = current.theme.name;
      library.remove(current.key);
      forgetUsbSketches();
      settings.set(THEME, index.themes[0].id);
      usbNote = 'Removed ' + name + '.';
    }

    /* ---------- the online store: the Store tab (store.js) ---------- */
    const dataDir = ctx.dataDir || process.cwd();
    const storeOn = () => settings.get('store') === 'on';
    const onStore = () => !classic() && tab === STORE_TAB && storeOn();
    let storeSel = 0; // which theme of the catalog the tab shows
    let storeArmed = false; // Install was pressed once: the next press installs
    let storeLooked = 0; // when the store last asked the site for anything
    let storeShown = false; // the Store tab was the one on show at the last frame
    let leaseRead = { at: 0, lease: null }; // the uplink's lease, read once a second at most
    let phoneQr = null;
    const store = new Store({
      dataDir,
      library,
      log,
      appVersion: version,
      shaders: SHADERS,
      fonts: index.fonts.length ? index.fonts : ['sans'],
      keys: STORE_KEYS,
      get: net.get,
      lease: () => {
        const now = Date.now();
        if (now - leaseRead.at > 1000 || now < leaseRead.at)
          leaseRead = { at: now, lease: net.readLease(dataDir) };
        return leaseRead.lease;
      },
      // parked: no speed known (a bench), or one under walking pace
      moving: () => {
        const v = vehicle.store.number('vehicle.speed');
        return page.isNum(v) && v > 3;
      },
      bundled: index.themes.map((th) => th.id),
      onChange: () => {
        forgetUsbSketches();
        if (onStore()) show();
      },
      onInstalled: (meta) => {
        storage = library.storage();
        // a new copy of the theme on show replaced its files: reload it, as from a stick
        if (meta.key !== current.key) return;
        try {
          current = loadTheme(current.key, library);
          engine.setTheme(themeShown(), current.fonts);
        } catch (e) {
          log.warn('theme reload failed: ' + e);
        }
      },
    });
    // a car that moves off ends a download, whatever is on screen by then
    setInterval(() => store.tick(), 1000);
    /** The site's page for this car as a QR code, the smallest that holds it. */
    const phoneCode = () => {
      if (!phoneQr) {
        const bytes = Buffer.from(store.phoneUrl(), 'utf8');
        let v = 1;
        while (v < 40 && qr.capacity(v, 'M') < bytes.length) v++;
        phoneQr = qr.encode(bytes, { version: v, ecl: 'M' });
      }
      return phoneQr;
    };
    /** Ask the site again: the catalog while there is none, then what a phone sent. */
    const storeLook = (opening) => {
      if (!onStore() || store.busy) return;
      storeLooked = Date.now();
      const age = Date.now() - store.loadedAt;
      if (!store.loaded || age > STORE_CATALOG_MS || age < 0 || (opening && age > 30000))
        store.refresh(() => store.loaded && store.checkInbox());
      else store.checkInbox();
    };
    const storeModel = () => {
      const m = { format: formatLabel, qr: null, lines: null, item: null };
      if (!storeOn()) {
        m.lines = [
          'The online store is off',
          'Themes from idv7lol.com, installed here without a USB stick.',
          'Turn it on in Settings > Online store.',
          'It needs internet for apps: mgu-uplink from the MGU Store and a phone hotspot.',
          'It works only while the car is parked.',
        ];
        return m;
      }
      m.qr = phoneCode();
      const blocked = store.blocked();
      if (!store.items.length) {
        m.lines = [
          'Online store',
          blocked ||
            store.error ||
            (store.busy || !store.loaded ? 'Loading the catalog...' : 'The catalog has no themes.'),
        ];
        return m;
      }
      storeSel = Math.max(0, Math.min(store.items.length - 1, storeSel));
      const it = store.items[storeSel];
      m.item = Object.assign({}, it, { status: store.statusOf(it) });
      m.at = storeSel + 1;
      m.count = store.items.length;
      m.progress =
        store.busy === it.id && store.progress ? store.progress.bytes / store.progress.total : null;
      m.note = store.error || blocked || store.note;
      m.bad = !!(store.error || blocked);
      m.hint = storeArmed
        ? 'Install ' + it.name + '? Press Yes, install. Next cancels.'
        : 'Next: another theme   ·   Install: this one   ·   From your phone: they install by themselves';
      return m;
    };
    // The bar's Theme and Palette buttons are Next and Install while the store shows.
    let barShown = '';
    const syncBar = () => {
      const want = onStore() ? (storeArmed ? 'armed' : 'store') : 'main';
      if (want === barShown) return;
      barShown = want;
      ui.text('BTN_THEME', translate(want === 'main' ? 'Theme' : 'Next'));
      ui.text(
        'BTN_PALETTE',
        translate(want === 'main' ? 'Palette' : want === 'armed' ? 'Yes, install' : 'Install'),
      );
    };
    function storeNext() {
      storeArmed = false;
      if (store.items.length) storeSel = (storeSel + 1) % store.items.length;
      store.note = '';
      store.error = '';
      return show();
    }
    function storeInstall() {
      const it = store.items[storeSel];
      if (!it || store.busy) return show();
      const status = store.statusOf(it);
      if (status === 'installed' || status === 'bundled') {
        storeArmed = false;
        store.note = it.name + ' is already in the car. Pick it in the Themes tab.';
        return show();
      }
      if (!storeArmed) {
        storeArmed = true;
        return show();
      }
      storeArmed = false;
      store.install(it);
      return show();
    }

    // The kit tells every setting it is given, the same value too (picked again in the HMI). Only a
    // real change rebuilds the layout: a rebuild that changes nothing still flashes the cluster.
    const last = { theme: settings.get(THEME), bottomStrip: settings.get('bottomStrip') };
    settings.onChange((k) => {
      redraw();
      if (k === THEME || String(k).indexOf('modeTheme') === 0) {
        // the theme follows the Theme setting, or the drive mode's (followChoice)
        failedKey = null;
        last.theme = settings.get(THEME);
        followChoice();
      }
      if (k === 'bottomStrip') {
        if (settings.get('bottomStrip') === last.bottomStrip) return;
        last.bottomStrip = settings.get('bottomStrip');
        engine.setTheme(themeShown(), current.fonts);
      }
      if (k === 'units') followUnits();
      if (k === 'ambient') {
        log.info('ambient: setting changed to ' + settings.get('ambient'));
        ambient.choose(settings.get('ambient'));
      }
      if (/^ambient./.test(String(k)) && k !== 'ambient') {
        log.info('ambient: setting ' + k + ' changed to ' + settings.get(k));
        ambientModes.settingChanged(k, Date.now());
      }
      if (k === 'palette') engine.recolour();
      // the store switched off: nothing more comes from the site, a download under way too
      if (k === 'store' && !storeOn()) store.cancel();
      // "Theme from USB on show > Remove it from the car" is a one-off: it goes back to Keep
      if (k === 'usbRemove' && settings.get('usbRemove') === 'remove') {
        removeUsbTheme();
        settings.set('usbRemove', 'keep');
      }
    });

    function draw() {
      const t = ctx.theme();
      const cv = ctx.canvas(W, H).clear(t.bg);
      const st = engine.status();
      const vs = vehicle.status();
      const state = stateNow();
      const signals = vehicle.store;
      const pid = paletteId();
      const modern = !classic();
      if (modern && tab === 0) {
        // the Theme setting's theme, which the cluster shows unless a drive mode chose another
        const keys = themeKeys();
        const picked = pickedKey();
        const i = Math.max(0, keys.indexOf(picked));
        const side = (d) => {
          if (keys.length < 2 || (keys.length === 2 && d < 0)) return null;
          const key = keys[(i + d + keys.length) % keys.length];
          const th = sketchOf(key);
          return th
            ? { theme: th, palette: th.paletteSelection.default, pic: pictureOf(key) }
            : null;
        };
        const mid = sketchOf(picked) || current.theme;
        const midPid = picked === current.key ? pid : mid.paletteSelection.default;
        const trying = preview.active(Date.now()) !== null;
        const elsewhere =
          !trying && picked !== current.key && !choice.factory && choice.from === 'mode'
            ? 'On the cluster in ' +
              driveThemes.modeName(choice.mode) +
              ' mode: ' +
              current.theme.name +
              ' (Settings > Theme in ' +
              driveThemes.modeName(choice.mode) +
              ' mode).'
            : '';
        page.themesPage(cv, t, {
          format: formatLabel,
          themes: [side(-1), { theme: mid, palette: midPid, pic: pictureOf(picked) }, side(1)],
          layer: G.layer,
          state,
          layers: mid.layers,
          paletteName: settings.get('palette') === 'auto' ? 'Auto (' + midPid + ')' : midPid,
          note: tryNote || usbNote || elsewhere,
          count: keys.length,
          at: i + 1,
          dx: dragX,
          go: stepTheme,
          tryLabel: trying ? 'End the trial (' + preview.left(Date.now()) + ' s)' : 'Try 10 s',
          tryOk: trying || driveThemes.parkedOf(signals),
          tryNote: trying || driveThemes.parkedOf(signals) ? '' : 'Only while parked',
          tryIt: tryTheme,
        });
      } else if (modern && tab === STORE_TAB) {
        page.storePage(cv, t, storeModel());
      } else if (modern && tab === DATA_TAB) {
        const litres = signals.number('fuel.volume');
        const range = signals.number('vehicle.range');
        page.dataPage(cv, t, {
          format: formatLabel,
          layer: G.layer,
          theme: { theme: current.theme, palette: pid, pic: pictureOf(current.key) },
          state,
          mode: text('drive.mode'),
          source: vs.demo ? 'Demo' : vehicle.live() ? 'Live' : 'Not live',
          speed: signals.number('vehicle.speed'),
          mph: groups().indexOf('speed') >= 0,
          rpm: signals.number('engine.rpm'),
          redline: 7000,
          gear: text('transmission.gear'),
          programme: text('transmission.mode'),
          fuelPct: signals.number('fuel.level'),
          fuelText:
            (page.isNum(litres) ? page.fmt(litres) + ' l' : '') +
            (page.isNum(litres) && page.isNum(range) ? '  ·  ' : '') +
            (page.isNum(range) ? page.fmt(range) + ' km' : ''),
          oil: signals.number('engine.oil.temp'),
          coolant: signals.number('engine.coolant.temp'),
        });
      } else {
        const n = modern ? tab - page.TEXT_TABS_FROM : textPageNo;
        const now = Date.now();
        const logLines = n === LOG_PAGE ? logs.recent(logDir, { warnOnly: logWarnOnly() }) : [];
        if (n === LOG_PAGE)
          logFrom = Math.max(0, Math.min(logFrom, logLines.length - page.LOG_ROWS));
        page.textPage(cv, t, n, {
          log: logLines,
          logFrom,
          logNote:
            (logWarnOnly() ? 'warnings only' : 'all lines') +
            '  ·  tap top/bottom half to page  ·  whole log: USB idv7lol/logs',
          format: formatLabel,
          version,
          state,
          themeLine:
            current.theme.name +
            '  ·  ' +
            current.theme.layers +
            ' layers  ·  ' +
            current.theme.compiledWith,
          rendererLine:
            (st.connected ? 'connected (' + st.backend + ')' : 'not connected') +
            '  ·  panel: ' +
            st.target +
            '  ·  refused ops: ' +
            st.refused +
            (st.map ? '  ·  map: ' + String(st.map).slice(0, 48) : '') +
            (st.textLayers ? '  ·  text layers: ' + st.textLayers : '') +
            (st.connected ? '  ·  cut-outs: ' + (client.cuts ? 'yes' : 'no') : '') +
            (cutOpen ? ' (Check Control area free)' : ''),
          carLine:
            (vs.demo ? 'DEMO' : vehicle.live() ? 'live' : 'not live') +
            '  ·  ' +
            page.fmt(signals.number('vehicle.speed')) +
            ' km/h  ·  ' +
            page.fmt(signals.number('engine.rpm')) +
            ' rpm  ·  gear ' +
            (text('transmission.gear') || '-') +
            '  ·  oil ' +
            page.fmt(signals.number('engine.oil.temp')) +
            '°  ·  coolant ' +
            page.fmt(signals.number('engine.coolant.temp')) +
            '°',
          modeLine:
            (text('drive.mode') || '-') +
            '  ·  shift programme ' +
            (text('transmission.mode') || '-') +
            '  ·  layout for it: ' +
            (choice.factory ? 'BMW original' : current.theme.name),
          fuel: vs.fuel,
          providers: vs.providers,
          recording:
            settings.get('recordDrive') === 'on' || recorder.list().length ? recorder.status() : '',
          ambient: ambient.status(),
          usb:
            library.list().length +
            ' installed  ·  ' +
            (usbNote ||
              (storage
                ? 'Themes cannot be saved: ' + storage
                : 'Copy themes to idv7lol/themes on a USB stick and plug it in.')),
          demo: vs.demo,
          signals: signals
            .ids()
            .sort()
            .map((id) => {
              const s = signals.get(id);
              const v = typeof s.value === 'number' ? Math.round(s.value * 100) / 100 : s.value;
              return {
                text: id + '  =  ' + v + '   (' + Math.round((now - s.at) / 100) / 10 + ' s)',
                fresh: s.valid && now - s.at < 3000,
              };
            }),
          raw: Object.keys(vs.raw).map((k) => k + ': ' + vs.raw[k]),
          connected: st.connected,
          lines: (engine.rendererStatus || 'open this page with the layout showing')
            .split('\n')
            .filter((l) => !/effect of idv7lol/.test(l)),
          footer:
            'messages sent: ' +
            st.messages +
            '   layers: ' +
            st.layers +
            '   targets: ' +
            st.targets,
          versions:
            'Versions: app ' +
            version +
            '  ·  theme ' +
            current.theme.version +
            '  ·  compiler ' +
            current.theme.compiledWith,
        });
        if (!modern)
          drawLabel(
            cv,
            'Show: ' +
              (showing() ? 'ON' : 'off') +
              '   ·   Theme: ' +
              current.theme.name +
              '   ·   Palette: ' +
              settings.get('palette') +
              '   ·   page ' +
              (textPageNo + 1) +
              '/' +
              page.CLASSIC_PAGES,
            48,
            504,
            15,
            t.dim,
          );
      }
      if (modern) G.frame(cv, t, page.MODERN_TABS, tab, [vs.demo && { text: 'DEMO' }]);
      return cv;
    }

    /** What the page shows now, as one string: it is drawn again only when this changes. */
    function shownNow() {
      const signals = vehicle.store;
      const state = stateNow();
      const modern = !classic();
      const parts = [
        modern ? 'm' + tab : 'c' + textPageNo,
        state.label,
        state.detail,
        current.key,
        paletteId(),
        settings.get('palette'),
        usbNote,
        ctx.theme().name,
        Math.round(dragX / 4),
        groups().join(','),
        tryNote,
        settings.get(THEME),
        driveThemes.parkedOf(signals),
      ];
      const n = (id, step) => {
        const v = signals.number(id);
        return page.isNum(v) ? Math.round(v / step) * step : '-';
      };
      if (modern && tab === 0) parts.push(themeKeys().length);
      else if (modern && tab === STORE_TAB) {
        const it = store.items[storeSel];
        parts.push(
          storeOn(),
          storeSel,
          storeArmed,
          store.items.length,
          store.busy,
          store.progress ? Math.floor((store.progress.bytes * 20) / store.progress.total) : '',
          store.note,
          store.error,
          storeOn() ? store.blocked() : '',
          it ? store.statusOf(it) : '',
        );
      } else if (modern && tab === DATA_TAB)
        parts.push(
          n('vehicle.speed', 1),
          n('engine.rpm', 20),
          text('transmission.gear'),
          text('transmission.mode'),
          text('drive.mode'),
          n('fuel.level', 1),
          n('fuel.volume', 1),
          n('vehicle.range', 1),
          n('engine.oil.temp', 1),
          n('engine.coolant.temp', 1),
          vehicle.status().demo,
          vehicle.live(),
        );
      // the text pages show values and their ages: twice a second (About: never by itself; Log: when
      // the log grows or is paged)
      else if ((modern ? tab - page.TEXT_TABS_FROM : textPageNo) === LOG_PAGE)
        parts.push(logSize(), logFrom, logWarnOnly());
      else if ((modern ? tab - page.TEXT_TABS_FROM : textPageNo) !== 3)
        parts.push(Math.floor(Date.now() / 500));
      return parts.join('|');
    }

    function render(force) {
      syncBar();
      if (onStore()) {
        if (!storeShown) storeLook(true);
        else if (Date.now() - storeLooked >= STORE_LOOK_MS) storeLook(false);
      } else storeArmed = false;
      storeShown = onStore();
      const now = shownNow();
      if (!force && now === drawn) return Promise.resolve();
      drawn = now;
      return ui.image('MAIN_GFX', draw());
    }
    // A button's own frame at once; a failure there is logged, never thrown at the kit.
    const show = () => render(true).catch((e) => log.warn('page: ' + ((e && e.stack) || e)));

    ui.onClick('BTN_SHOW', () => {
      settings.set('show', showing() ? 'off' : 'on');
      return show();
    });
    /** The theme d places on (1: the next, -1: the one before), round the list. */
    function stepTheme(d) {
      const ids = themeKeys();
      if (ids.length < 2) return show();
      const i = Math.max(0, ids.indexOf(pickedKey()));
      usbNote = '';
      tryNote = '';
      settings.set(THEME, ids[(i + d + ids.length) % ids.length]);
      return show();
    }
    ui.onClick('BTN_THEME', () => (onStore() ? storeNext() : stepTheme(1)));
    // Themes tab, where the kit hands the page a finger's whole gesture: the sketches follow it,
    // far enough sideways is the next theme (to the left) or the one before, and a tap on a
    // neighbour's sketch is that theme. Anywhere else the kit keeps the touch.
    if (ctx.onTouch)
      ctx.onTouch((phase, x, y) => {
        if (phase === 1) {
          touchDown = null;
          // Log page: a tap in its upper half shows newer lines, in its lower half older ones
          const onLog = classic() ? textPageNo === LOG_PAGE : tab === LOG_TAB;
          if (onLog && y >= page.TOP && y <= page.BOTTOM) {
            logFrom = Math.max(
              0,
              logFrom + (y < (page.TOP + page.BOTTOM) / 2 ? -1 : 1) * (page.LOG_ROWS - 1),
            );
            show();
            return true;
          }
          if (classic() || tab !== 0 || y < page.TOP || y > page.BOTTOM) return false;
          touchDown = { x, y, far: 0 };
          return true;
        }
        if (!touchDown) return false;
        const dx = x - touchDown.x;
        touchDown.far = Math.max(touchDown.far, Math.abs(dx), Math.abs(y - touchDown.y));
        if (phase === 2) {
          dragX = Math.abs(dx) < 12 ? 0 : dx;
          // a frame per move, one at a time (the page's own loop runs twice a second)
          if (!dragBusy) {
            dragBusy = true;
            const done = () => {
              dragBusy = false;
            };
            render(true).then(done, done);
          }
          return true;
        }
        const down = touchDown;
        touchDown = null;
        dragX = 0;
        if (Math.abs(dx) >= page.THEMES.swipe) stepTheme(dx < 0 ? 1 : -1);
        else if (down.far < 30 && page.tryAt(x, y)) tryTheme();
        else if (down.far < 30 && page.themeAt(x, y)) stepTheme(page.themeAt(x, y));
        else show();
        return true;
      });
    ui.onClick('BTN_PALETTE', () => {
      if (onStore()) return storeInstall();
      const ids = ['auto'].concat(Object.keys(current.theme.palettes));
      const i = ids.indexOf(settings.get('palette'));
      settings.set('palette', ids[(i + 1) % ids.length]);
      return show();
    });
    // Page: the next tab (the kit leaves this button out where its tabs can be tapped)
    ui.onClick('BTN_PAGE', () => {
      if (classic()) textPageNo = (textPageNo + 1) % page.CLASSIC_PAGES;
      else tab = (tab + 1) % page.MODERN_TABS.length;
      return show();
    });
    ctx.onTab((i) => {
      if (classic() || i === tab || i < 0 || i >= page.MODERN_TABS.length) return;
      tab = i;
      show();
    });
    if (ctx.onLayout) ctx.onLayout(redraw);
    ui.onVisible((name, on) => {
      if (name === 'MAIN' && on) redraw();
    });
    if (ui.onFocus)
      ui.onFocus((name, on) => {
        if (name === 'MAIN' && on) redraw();
      });

    ctx.loop('MAIN', 2, () => render(false));
    show();

    // Themes on a USB stick install by themselves; the driver picks them with Theme. Started
    // last: a stick that is in already reports at once, and by then the page can be drawn.
    const usb = new UsbWatcher({
      library,
      log,
      appVersion: version,
      shaders: SHADERS,
      fonts: index.fonts.length ? index.fonts : ['sans'],
      onChange: (results) => {
        const ok = results.filter((r) => r.ok).map((r) => r.theme.name);
        const bad = results.filter((r) => !r.ok);
        forgetUsbSketches();
        storage = library.storage();
        // A new copy of the theme on show replaced its files: reload it so the
        // layout and its pictures come from the same version.
        if (results.some((r) => r.ok && r.theme.key === current.key)) {
          try {
            current = loadTheme(current.key, library);
            engine.setTheme(themeShown(), current.fonts);
          } catch (e) {
            log.warn('theme reload failed: ' + e);
          }
        }
        usbNote =
          (ok.length ? 'Installed from USB: ' + ok.join(', ') + '. Press Theme to pick it.' : '') +
          (bad.length
            ? (ok.length ? '  ' : '') +
              'Refused ' +
              bad.map((r) => r.file + ' (' + r.reason + ')').join(', ')
            : '');
        show();
      },
    });
    usb.start();
  },
});
