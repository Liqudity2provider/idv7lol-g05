import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const amb = require('./ambient.js') as {
  Ambient: new (o: object) => {
    start(): Promise<void>;
    colour(v: object): void;
    choose(v: string): void;
    status(): string;
    slot: number | null;
  };
  slotOf(raw: unknown): number | null;
  request(n: number): Record<string, unknown>;
};

const flush = () => new Promise((r) => setTimeout(r, 0));

function fakeCar(opts: { refuse?: boolean; unreachable?: boolean } = {}) {
  const sets: Array<{ field: string; value: Record<string, unknown> }> = [];
  let handler: ((v: object) => void) | null = null;
  const lines: string[] = [];
  const log = {
    info: (m: string) => lines.push('I ' + m),
    warn: (m: string) => lines.push('W ' + m),
  };
  const signals = {
    watch: (_iface: string, _inst: string, h: Record<string, (v: object) => void>) => {
      handler = h.statusAmbientLightInteriorColour!;
      return Promise.resolve(
        opts.unreachable
          ? { available: false, proxy: null, error: 'no SOME/IP config' }
          : { available: true, proxy: {}, error: null },
      );
    },
    set: (_p: object, field: string, value: Record<string, unknown>) => {
      if (opts.refuse) return Promise.reject(new Error('E_REFUSED'));
      sets.push({ field, value });
      return Promise.resolve();
    },
  };
  const store: Record<string, unknown> = {};
  const a = new amb.Ambient({
    signals,
    log,
    store: { set: (id: string, v: unknown) => (store[id] = v) },
  });
  return { a, sets, lines, store, send: (v: object) => handler!(v) };
}

describe('ambient', () => {
  it('reads BMW colour slots', () => {
    expect(amb.slotOf('FARBAUSWAHL_7')).toBe(7);
    expect(amb.slotOf(12)).toBe(12);
    expect(amb.slotOf('FARBAUSWAHL_13')).toBeNull();
    expect(amb.slotOf('SIGNAL_UNBEFUELLT')).toBeNull();
  });

  it('sets only the colour slot, the rest left unfilled', () => {
    const r = amb.request(3);
    expect(r.controlMenuAmbientePanoramicRoofInteriorLighting).toBe('FARBAUSWAHL_3');
    expect(r.controlModeAmbientePanoramicRoofInteriorLighting).toBe('SIGNAL_UNBEFUELLT');
  });

  it('logs what the car shows and sets a chosen colour once', async () => {
    const c = fakeCar();
    await c.a.start();
    c.send({ statusMenuAmbientePanoramicRoofInteriorLighting: 'FARBAUSWAHL_2' });
    expect(c.store['light.ambient.colour']).toBe(2);
    c.a.choose('leave');
    c.a.choose('2');
    expect(c.sets).toHaveLength(0);
    c.a.choose('5');
    await flush();
    await flush();
    expect(c.sets).toEqual([{ field: 'ambientLightInteriorColour', value: amb.request(5) }]);
    expect(c.lines.some((l) => l.startsWith('I ambient: colour 5 taken'))).toBe(true);
    expect(c.a.status()).toContain('last set: colour 5 (taken)');
  });

  it('logs a refusal and an unreachable light', async () => {
    const refused = fakeCar({ refuse: true });
    await refused.a.start();
    refused.a.choose('4');
    await flush();
    await flush();
    expect(
      refused.lines.some((l) => l.startsWith('W ambient: setting colour 4 refused: E_REFUSED')),
    ).toBe(true);

    const gone = fakeCar({ unreachable: true });
    await gone.a.start();
    gone.a.choose('4');
    expect(gone.lines.some((l) => l.includes('cannot reach the ambient light'))).toBe(true);
    expect(gone.lines.some((l) => l.includes('colour 4 not set'))).toBe(true);
  });
});
