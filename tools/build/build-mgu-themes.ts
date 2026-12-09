/**
 * Compiles the themes the car app carries (BUNDLED, below) into the idv7lol MGU app.
 *
 *   npx tsx tools/build/build-mgu-themes.ts
 *
 * The app kit ships only top-level files, so each theme becomes
 * apps/idv7lol/theme_<id>.js (a CommonJS module with the compiled theme) and
 * each font family apps/idv7lol/font_<family>.wad (R8 atlas) plus
 * font_<family>.js (metrics), and a small picture of it for the app's theme picker
 * thumb_<id>.wad (theme-compiler thumbnail.ts). themes_index.js lists them and app.json's
 * "clusterTheme", "modeTheme…" and "palette" settings are refreshed from the result.
 */
import {
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  unlinkSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as prettier from 'prettier';
import { parseThemeJson } from '../../packages/theme-schema/src/index.js';
import { compileThemeFile, imagesFor } from '../../packages/theme-compiler/src/node.js';
import { encodeThumbnail, renderThumbnail } from '../../packages/theme-compiler/src/thumbnail.js';
import type { CompiledTheme } from '../../packages/theme-compiler/src/types.js';
import { SHADERS } from '../../packages/theme-compiler/src/glsl.js';

const APP = 'apps/idv7lol';

/** Writes a generated file the repository's format check reads, in the repository's format. */
async function writeFormatted(path: string, text: string): Promise<void> {
  const options = (await prettier.resolveConfig(path)) ?? {};
  writeFileSync(path, await prettier.format(text, { ...options, filepath: path }));
}
/**
 * The themes the car app carries, as folders under themes/, in the order its list shows them.
 * Every other theme reaches the car from the Studio or the site, on a USB stick.
 */
const BUNDLED = [
  'm-view',
  'm-track',
  'm-setup',
  'lily-pad',
  'map-view',
  'modern',
  'neon-drive',
  'night-minimal',
  'supercar-track',
  'community/analog-sport',
  'community/classic-m-cluster',
  'community/ct-apex',
  'community/digital-dash',
  'community/gt3',
  'community/kb-live',
  'community/kb-neon',
];
/**
 * What the app may take on the head unit, unpacked. The app manager refuses an install over the
 * `maxDiskUsage` the package declares (car app 0.2.27 took 22.3 MB under the kit's default of
 * 20 MiB and failed with E_APP_MANAGER_MAX_DISK_USAGE_EXCEEDED; app.json declares 50 MiB since
 * 0.2.29). Kept under the old limit all the same, the only one an install is known to pass: a
 * picture is stored as raw RGBA at the size it is drawn, so a wide backdrop takes megabytes.
 * G05 fork: 16 MiB, for M View, M Track and M Setup; still under the kit's old default of 20 MiB
 * that 0.2.27 failed at with 22.3 MB, and far under the 50 MiB app.json declares.
 */
const DISK_BUDGET = 16 * 1024 * 1024;
/** The theme a new install starts with. */
const DEFAULT_THEME = 'm-view';
const THEME_DIRS = BUNDLED.filter((d) => {
  const there = existsSync(join('themes', d, 'theme.json'));
  if (!there) console.error(`FAIL themes/${d}: no theme.json`);
  return there;
});
if (THEME_DIRS.length !== BUNDLED.length) process.exitCode = 1;
/** What this build writes, so that what an earlier one left of a theme no longer carried goes. */
const written = new Set<string>();

const index: Array<{
  id: string;
  name: string;
  module: string;
  palettes: string[];
  thumb?: string;
}> = [];
let thumbBytes = 0;

/**
 * The theme's picture for the car app's theme picker (theme-compiler thumbnail.ts), written as
 * thumb_<slug>.wad. Returns the file's name, or undefined (the app shows the sketch then).
 */
function writeThumbnail(file: string, slug: string): string | undefined {
  try {
    const parsed = parseThemeJson(readFileSync(file, 'utf8'));
    if (!parsed.ok) return undefined;
    const pic = renderThumbnail(parsed.theme, imagesFor(parsed.theme, dirname(resolve(file))));
    const data = encodeThumbnail(pic.width, pic.height, pic.rgba);
    const name = `thumb_${slug}.wad`;
    writeFileSync(join(APP, name), data);
    written.add(name);
    thumbBytes += data.length;
    return name;
  } catch (e) {
    console.error(`WARN ${file}: no picture for the theme picker (${String(e)}), the sketch shows`);
    return undefined;
  }
}
const fonts = new Set<string>();
let failed = false;

for (const dir of THEME_DIRS) {
  const file = join('themes', dir, 'theme.json');
  const result = compileThemeFile(file);
  if (!result.compiled) {
    failed = true;
    console.error(`FAIL ${file}: ${result.report.errors.map((e) => e.message).join('; ')}`);
    continue;
  }
  const c: CompiledTheme = result.compiled;
  const slug = c.id.replace(/[^a-z0-9]+/g, '_');
  const module = `theme_${slug}`;
  // The kit ships top-level files only: each baked image becomes <theme>_<component>.wad.
  const imagesByPath = new Map<string, string>();
  for (const img of c.images) {
    const wad = `${slug}_${img.componentId.replace(/[^a-z0-9]+/g, '_')}.wad`;
    imagesByPath.set(img.file, wad);
    img.file = wad;
  }
  // and each picture a layer samples (a custom icon, a needle of your own) <theme>_<layer>.wad
  for (const p of c.pieces) {
    if (!p.texture) continue;
    const wad = `${slug}_${p.key.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}.wad`;
    imagesByPath.set(p.texture.file, wad);
    p.texture.file = wad;
  }
  writeFileSync(
    join(APP, `${module}.js`),
    `'use strict';\n/* Generated by tools/build/build-mgu-themes.ts from ${file.replace(/\\/g, '/')}. Do not edit. */\nmodule.exports = ${JSON.stringify(c)};\n`,
  );
  written.add(`${module}.js`);
  for (const f of result.files) {
    if (f.path.startsWith('fonts/') && f.path.endsWith('.r8')) {
      const fam = f.path.slice(6, -3);
      fonts.add(fam);
      writeFileSync(join(APP, `font_${fam}.wad`), f.data as Uint8Array);
    } else if (f.path.startsWith('fonts/') && f.path.endsWith('.json')) {
      const fam = f.path.slice(6, -5);
      writeFileSync(
        join(APP, `font_${fam}.js`),
        `'use strict';\n/* Generated: metrics of the ${fam} SDF atlas (font_${fam}.wad). */\nmodule.exports = ${f.data as string};\n`,
      );
    } else if (imagesByPath.has(f.path)) {
      writeFileSync(join(APP, imagesByPath.get(f.path)!), f.data as Uint8Array);
      written.add(imagesByPath.get(f.path)!);
    }
  }
  const thumb = writeThumbnail(file, slug);
  index.push({
    id: c.id,
    name: c.name,
    module,
    palettes: Object.keys(c.palettes),
    ...(thumb ? { thumb } : {}),
  });
  console.log(
    `OK   ${file} → ${APP}/${module}.js (${c.layers} layers, ${result.report.warnings.length} warnings)`,
  );
}

// A theme module or picture of a theme the app no longer carries (font_*.wad are the fonts').
if (!failed) {
  for (const name of readdirSync(APP)) {
    const generated = /^theme_.*\.js$/.test(name) || (/\.wad$/.test(name) && !/^font_/.test(name));
    if (generated && !written.has(name)) {
      unlinkSync(join(APP, name));
      console.log(`gone ${APP}/${name}`);
    }
  }
}

writeFileSync(
  join(APP, 'themes_index.js'),
  `'use strict';\n/* Generated by tools/build/build-mgu-themes.ts. Do not edit. */\nmodule.exports = ${JSON.stringify({ themes: index, fonts: [...fonts] }, null, 2)};\n`,
);

// Every shader the compiler can emit. Themes installed from a USB stick carry no
// GLSL; the app takes their shaders from here by name.
await writeFormatted(
  join(APP, 'shaders.js'),
  `'use strict';
/* Generated by tools/build/build-mgu-themes.ts. Do not edit. */
module.exports = ${JSON.stringify(SHADERS, null, 2)};
`,
);

// Refresh the theme and palette choices in app.json.
const appJsonPath = join(APP, 'app.json');
if (existsSync(appJsonPath)) {
  const app = JSON.parse(readFileSync(appJsonPath, 'utf8')) as {
    settings: Array<{ key: string; options?: string[][]; default?: string }>;
  };
  const themeSetting = app.settings.find((s) => s.key === 'clusterTheme');
  if (themeSetting) {
    themeSetting.options = index.map((t) => [t.id, t.name]);
    themeSetting.default = index.some((t) => t.id === DEFAULT_THEME)
      ? DEFAULT_THEME
      : (index[0]?.id ?? '');
  }
  // A theme per drive mode (apps/idv7lol/drive_themes.js): the Theme setting's, the factory
  // cluster, or one of the bundled themes.
  for (const s of app.settings.filter((x) => /^modeTheme[A-Z]/.test(x.key)))
    s.options = [
      ['theme', 'Same as Theme'],
      ['factory', 'BMW original (factory cluster)'],
      ...index.map((t) => [t.id, t.name]),
    ];
  const paletteSetting = app.settings.find((s) => s.key === 'palette');
  if (paletteSetting) {
    const ids = [...new Set(index.flatMap((t) => t.palettes))];
    paletteSetting.options = [
      ['auto', 'Automatic (driving mode)'],
      ...ids.map((p) => [p, `Palette: ${p}`]),
    ];
  }
  await writeFormatted(appJsonPath, JSON.stringify(app, null, 2) + '\n');
}

if (!failed) {
  let bytes = 0;
  for (const name of readdirSync(APP)) {
    const st = statSync(join(APP, name));
    if (st.isFile() && !/\.test\.ts$/.test(name)) bytes += st.size;
  }
  const mb = (n: number) => (n / 1048576).toFixed(1);
  console.log(`${APP}: ${mb(bytes)} MiB unpacked, budget ${mb(DISK_BUDGET)} MiB`);
  console.log(`theme pictures: ${(thumbBytes / 1024).toFixed(1)} KiB`);
  if (bytes > DISK_BUDGET) {
    console.error(`FAIL ${APP} takes ${mb(bytes)} MiB, over the budget: carry fewer themes`);
    failed = true;
  }
}
if (failed) process.exitCode = 1;
