import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  discoverSources,
  isTestPath,
  lexSource,
  type ProgramSource,
} from '../../../tests/util/source-scan.js';
import {
  constraintCountExceeded,
  existingAndSeedCountExceeded,
  existingCountExceeded,
  parameterCountExceeded,
  rowCountExceeded,
  seedCountExceeded,
  testCountExceeded,
  valueCountExceeded,
} from './limit-messages.js';

/**
 * Each count refusal is stated twice -- once here, once in C++ -- so nothing at
 * build time makes one follow the other. This rebuilds each C++ sentence from
 * its own source: the definition's return expression, read term by term, with
 * each argument replaced by a stand-in and each limit resolved from the
 * constant it names. The TypeScript builder is then called with the same
 * stand-ins, and the two sentences must be identical.
 *
 * Definitions and constants are found by name across the C++ sources, as in
 * `budget.test.ts`, so moving one does not need this file repointed.
 */

/** Each C++ builder, beside the TypeScript builder that must spell it alike. */
const BUILDERS: ReadonlyArray<[string, (...args: never[]) => string]> = [
  ['ParameterCountExceededMessage', parameterCountExceeded],
  ['ValueCountExceededMessage', valueCountExceeded],
  ['ConstraintCountExceededMessage', constraintCountExceeded],
  ['TestCountExceededMessage', testCountExceeded],
  ['SeedCountExceededMessage', seedCountExceeded],
  ['ExistingCountExceededMessage', existingCountExceeded],
  ['ExistingAndSeedCountExceededMessage', existingAndSeedCountExceeded],
];

/** The C++ builder that picks a row refusal by the caller's key. */
const DISPATCH_NAME = 'RowCountExceededMessage';

/** The keys a row array is read under. */
const ROW_FIELDS = ['tests', 'seeds', 'existing'] as const;

/** Stand-ins for the arguments a builder interpolates, by C++ parameter type. */
const COUNT = 1234567;
const SUBJECT = '<subject>';

/** Every C++ source the engine ships, with its comments removed, keyed by path. */
function cppTexts(): Map<string, string> {
  const texts = new Map<string, string>();
  const sources: ProgramSource[] = discoverSources().programs.filter(
    (source) => source.family === 'c-like' && !isTestPath(source.relativePath),
  );
  for (const source of sources) {
    texts.set(
      source.relativePath,
      lexSource(readFileSync(source.absolutePath, 'utf8'), source.family).withoutComments,
    );
  }
  return texts;
}

/** The one match of @p pattern across the sources, refusing none or several. */
function theOne(
  texts: ReadonlyMap<string, string>,
  pattern: string,
  what: string,
): RegExpMatchArray {
  const found: RegExpMatchArray[] = [];
  for (const text of texts.values()) {
    found.push(...text.matchAll(new RegExp(pattern, 'g')));
  }
  if (found.length !== 1) {
    throw new Error(`Expected exactly one ${what} in the C++ sources, found ${found.length}.`);
  }
  return found[0];
}

/** A C++ definition returning a std::string: its parameter list and its body. */
function definition(
  texts: ReadonlyMap<string, string>,
  name: string,
): { parameters: string; body: string } {
  const match = theOne(
    texts,
    `std::string ${name}\\(([^)]*)\\)\\s*\\{([\\s\\S]*?)\\n\\}`,
    `definition of ${name}`,
  );
  return { parameters: match[1], body: match[2] };
}

/** A `constexpr` constant declared anywhere in the C++ sources, by its name. */
function cppConstant(texts: ReadonlyMap<string, string>, name: string): number {
  return theOne(texts, `inline constexpr \\w+ ${name} = ([^;]+);`, `declaration of ${name}`)[1]
    .split('*')
    .map((factor) => Number(factor.trim().replaceAll("'", '')))
    .reduce((product, factor) => product * factor, 1);
}

/**
 * The sentence a C++ builder returns, with its arguments as stand-ins, and the
 * stand-ins in parameter order so the TypeScript builder can be given the same.
 *
 * The body must be one `return` of terms joined by `+`: string literals, the
 * builder's own parameters, and `std::to_string` of a parameter or a constant.
 * Anything else is refused rather than half-read.
 */
function cppMessage(
  texts: ReadonlyMap<string, string>,
  name: string,
): { message: string; args: Array<number | string> } {
  const { parameters, body } = definition(texts, name);
  const standIns = new Map<string, number | string>();
  for (const declaration of parameters.split(',').filter((part) => part.trim().length > 0)) {
    const words = declaration.trim().split(/[\s&*]+/);
    standIns.set(words[words.length - 1], /size_t/.test(declaration) ? COUNT : SUBJECT);
  }
  const expression = body.match(/^\s*return ([\s\S]*);\s*$/);
  if (expression === null) {
    throw new Error(`${name} is not a single return; the rebuild cannot stand for it.`);
  }
  const source = expression[1];
  const term = /\s*(?:"((?:[^"\\\n]|\\.)*)"|std::to_string\((\w+)\)|(\w+))\s*(\+|$)/y;
  let message = '';
  while (term.lastIndex < source.length) {
    const match = source.match(term);
    if (match === null) {
      throw new Error(`${name} has a term the rebuild cannot stand for it.`);
    }
    const [, literal, converted, bare, joiner] = match;
    const named = converted ?? bare;
    if (literal !== undefined) {
      message += literal;
    } else if (standIns.has(named)) {
      message += String(standIns.get(named));
    } else if (converted !== undefined) {
      message += String(cppConstant(texts, converted));
    } else {
      throw new Error(`${name} names ${bare}, which the rebuild cannot stand for it.`);
    }
    if (joiner === '') {
      break;
    }
  }
  return { message, args: [...standIns.values()] };
}

/** Which C++ builder the dispatcher picks for each row key. */
function cppDispatch(texts: ReadonlyMap<string, string>): Map<string, string> {
  const { body } = definition(texts, DISPATCH_NAME);
  const chosen = new Map<string, string>();
  for (const match of body.matchAll(/if \(field == "(\w+)"\) return (\w+)\(count\);/g)) {
    chosen.set(match[1], match[2]);
  }
  const branches = [...body.matchAll(/\bif\b/g)].length;
  const fallback = body.match(/\n\s*return (\w+)\(count\);\s*$/);
  if (chosen.size !== branches || fallback === null) {
    throw new Error(`${DISPATCH_NAME} is not a run of key tests; the rebuild cannot stand for it.`);
  }
  for (const field of ROW_FIELDS) {
    if (!chosen.has(field)) {
      chosen.set(field, fallback[1]);
    }
  }
  return chosen;
}

describe('the count-limit refusals', () => {
  const texts = cppTexts();

  it('finds the C++ definitions wherever they are written', () => {
    expect(texts.size).toBeGreaterThan(10);
    for (const [name] of BUILDERS) {
      expect(definition(texts, name).body, name).toContain('return');
    }
  });

  for (const [name, build] of BUILDERS) {
    it(`words ${name} exactly as the C++ model layer does`, () => {
      const { message, args } = cppMessage(texts, name);
      expect((build as (...args: unknown[]) => string)(...args)).toBe(message);
    });
  }
});

describe('the row refusal chosen by key', () => {
  const texts = cppTexts();
  const dispatch = cppDispatch(texts);

  for (const field of ROW_FIELDS) {
    it(`gives ${field} the sentence the C++ dispatcher gives it`, () => {
      const cpp = cppMessage(texts, dispatch.get(field) ?? '');
      expect(rowCountExceeded(field, COUNT)).toBe(cpp.message);
    });
  }

  it('names each row array by its own key', () => {
    const sentences = ROW_FIELDS.map((field) => rowCountExceeded(field, COUNT));
    expect(new Set(sentences).size).toBe(ROW_FIELDS.length);
  });
});

describe('the rebuild reports a definition that has changed', () => {
  const definitionOf = (expression: string, maximum = 256): Map<string, string> =>
    new Map([
      [
        'fixture.h',
        [
          `inline constexpr size_t kFixtureMaximum = ${maximum};`,
          'inline std::string FixtureMessage(size_t count) {',
          `  return ${expression};`,
          '}',
        ].join('\n'),
      ],
    ]);
  const wording =
    '"Fixture count " + std::to_string(count) + " exceeds maximum of " + std::to_string(kFixtureMaximum)';

  it('rebuilds the sentence a definition writes', () => {
    expect(cppMessage(definitionOf(wording), 'FixtureMessage').message).toBe(
      `Fixture count ${COUNT} exceeds maximum of 256`,
    );
  });

  it('reports a limit renumbered on the C++ side alone', () => {
    expect(cppMessage(definitionOf(wording, 512), 'FixtureMessage').message).not.toBe(
      cppMessage(definitionOf(wording), 'FixtureMessage').message,
    );
  });

  it('refuses a term it cannot read', () => {
    expect(() =>
      cppMessage(definitionOf('"Fixture count " + Render(count)'), 'FixtureMessage'),
    ).toThrow(/cannot stand for it/);
  });

  it('refuses to guess when the definition is gone', () => {
    expect(() => cppMessage(new Map([['fixture.cpp', 'int main() {}']]), 'FixtureMessage')).toThrow(
      /found 0/,
    );
  });
});
