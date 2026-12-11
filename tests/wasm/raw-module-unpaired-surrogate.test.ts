import { beforeAll, describe, expect, it } from 'vitest';
import * as wasm from '../../js/index.js';
import type { GenerateInput, Parameter, TestCase } from '../../js/types.js';

/// A string with an unpaired UTF-16 surrogate has no UTF-8 form, and the
/// documented limits say it is refused as invalid input on every surface. The
/// compiled module receives such text as an encoded surrogate in an otherwise
/// ordinary string, so it has to refuse it itself: an embedder loading
/// `dist/coverwise.js` gets none of the checks the npm entry runs first. Each
/// case drives the module directly and requires the npm entry's own message.

interface RawResult {
  error?: true;
  code?: number;
  message?: string;
  tests?: unknown[];
}

interface RawModule {
  generate(input: unknown): RawResult;
  analyzeCoverage(
    parameters: unknown,
    tests: unknown,
    strength: unknown,
    constraints: unknown,
  ): RawResult;
  extendTests(existing: unknown, input: unknown): RawResult;
}

const INVALID_INPUT = 3;

/// Lone high, lone low, and a lone high between ordinary characters.
const LONE_SURROGATES = ['a\ud800', '\udc00b', 'a\ud800b'];

let raw: RawModule;

beforeAll(async () => {
  await wasm.init();
  // @ts-expect-error — built by `yarn build:wasm`, aliased to dist/ in vitest.
  const createModule = await import('../coverwise.js');
  raw = (await createModule.default()) as RawModule;
});

const model = (): Parameter[] => [
  { name: 'n', values: ['a', 'b'] },
  { name: 'm', values: ['x', 'y'] },
];

/// One input shape, handed to the module and to the npm entry alike.
interface Case {
  place: string;
  /// Builds the input with `bad` written into the place under test.
  build: (bad: string) => { parameters: Parameter[]; constraints?: string[]; rows?: TestCase[] };
}

const cases: Case[] = [
  {
    place: 'a parameter name',
    build: (bad) => ({ parameters: [{ name: bad, values: ['a', 'b'] }, model()[1]] }),
  },
  {
    place: 'a parameter value',
    build: (bad) => ({ parameters: [{ name: 'n', values: ['a', bad] }, model()[1]] }),
  },
  {
    place: 'a constraint',
    build: (bad) => ({ parameters: model(), constraints: [bad] }),
  },
  {
    place: 'a row value',
    build: (bad) => ({ parameters: model(), rows: [{ n: bad, m: 'x' }] }),
  },
  {
    place: 'a row key',
    build: (bad) => ({ parameters: model(), rows: [{ n: 'a', m: 'x', [bad]: 'q' }] }),
  },
];

/// The surfaces that take rows, each as the pair of calls it is checked by.
interface Entry {
  name: string;
  viaModule: (c: ReturnType<Case['build']>) => RawResult;
  viaNpm: (c: ReturnType<Case['build']>) => unknown;
}

const entries: Entry[] = [
  {
    name: 'generate',
    viaModule: (c) =>
      raw.generate({ parameters: c.parameters, constraints: c.constraints, seeds: c.rows }),
    viaNpm: (c) =>
      wasm.generate({
        parameters: c.parameters,
        constraints: c.constraints,
        seeds: c.rows,
      } as GenerateInput),
  },
  {
    name: 'analyzeCoverage',
    viaModule: (c) => raw.analyzeCoverage(c.parameters, c.rows ?? [], 2, c.constraints ?? []),
    viaNpm: (c) => wasm.analyzeCoverage(c.parameters, c.rows ?? [], 2, c.constraints ?? []),
  },
  {
    name: 'extendTests',
    viaModule: (c) =>
      raw.extendTests(c.rows ?? [], { parameters: c.parameters, constraints: c.constraints }),
    viaNpm: (c) =>
      wasm.extendTests(c.rows ?? [], {
        parameters: c.parameters,
        constraints: c.constraints,
      } as GenerateInput),
  },
];

/// The npm entry's message as the module can spell it: a message that quotes the
/// offending text leaves the module as UTF-8, where each byte of an encoded
/// surrogate decodes to one replacement character.
function npmMessage(call: () => unknown): string {
  try {
    call();
  } catch (thrown) {
    return (thrown as Error).message.replace(/[\ud800-\udfff]/g, '\ufffd\ufffd\ufffd');
  }
  throw new Error('the npm entry accepted the input');
}

describe('the compiled module reading text with an unpaired surrogate', () => {
  for (const entry of entries) {
    describe(entry.name, () => {
      for (const { place, build } of cases) {
        for (const bad of LONE_SURROGATES) {
          it(`refuses ${JSON.stringify(bad)} in ${place} with the npm entry's message`, () => {
            const input = build(bad);
            const result = entry.viaModule(input);
            expect(result.error).toBe(true);
            expect(result.code).toBe(INVALID_INPUT);
            expect(result.message).toContain('unpaired surrogate');
            expect(result.message).toBe(npmMessage(() => entry.viaNpm(input)));
          });
        }
      }

      it('accepts a well-formed astral character in a name, a value and a row', () => {
        const input = {
          parameters: [
            { name: '\u{1f600}', values: ['\u{1f600}', 'b'] },
            { name: 'm', values: ['x', 'y'] },
          ],
          rows: [{ '\u{1f600}': '\u{1f600}', m: 'x' }],
        };
        const result = entry.viaModule(input);
        expect(result.error).toBeUndefined();
      });
    });
  }

  describe('fields the npm entry reads the same way', () => {
    const modelInput = (extra: Record<string, unknown>) => ({ parameters: model(), ...extra });

    it('refuses an unpaired surrogate in a weight value name', () => {
      const input = modelInput({ weights: { n: { 'a\ud800': 2 } } });
      const result = raw.generate(input);
      expect(result.error).toBe(true);
      expect(result.code).toBe(INVALID_INPUT);
      expect(result.message).toBe(npmMessage(() => wasm.generate(input as GenerateInput)));
    });

    it('refuses an unpaired surrogate in a weight parameter name', () => {
      const input = modelInput({ weights: { 'n\ud800': { a: 2 } } });
      const result = raw.generate(input);
      expect(result.error).toBe(true);
      expect(result.code).toBe(INVALID_INPUT);
      expect(result.message).toBe(npmMessage(() => wasm.generate(input as GenerateInput)));
    });

    it('refuses an unpaired surrogate in a sub-model parameter name', () => {
      const input = modelInput({ subModels: [{ parameters: ['n', 'm\ud800'], strength: 2 }] });
      const result = raw.generate(input);
      expect(result.error).toBe(true);
      expect(result.code).toBe(INVALID_INPUT);
      expect(result.message).toBe(npmMessage(() => wasm.generate(input as GenerateInput)));
    });

    it('refuses an unpaired surrogate in an alias and in a class name', () => {
      for (const field of ['aliases', 'class']) {
        const entry = field === 'aliases' ? { aliases: ['x\ud800'] } : { class: 'x\ud800' };
        const input = {
          parameters: [{ name: 'n', values: [{ value: 'a', ...entry }, 'b'] }, model()[1]],
        };
        const result = raw.generate(input);
        expect(result.error).toBe(true);
        expect(result.code).toBe(INVALID_INPUT);
        expect(result.message).toBe(npmMessage(() => wasm.generate(input as GenerateInput)));
      }
    });
  });
});
