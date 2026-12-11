import { BoundaryType } from '../model/boundary.js';
import { parseConstraint } from '../model/constraint-parser.js';
import { ErrorCode } from '../model/error.js';
import {
  acceptOptions,
  createGenerateOptions,
  ExtendMode,
  type GenerateOptions,
  NO_CHARGED_TEXT,
} from '../model/generate-options.js';
import { Parameter, resolveValueName, ValueResolver } from '../model/parameter.js';
import { type GenerateResult, UNASSIGNED } from '../model/test-case.js';
import { MAX_DIAGNOSTIC_TUPLES } from '../model/tuning-limits.js';
import { validateConstraintReport } from '../validator/constraint-validator.js';
import { validateCoverage } from '../validator/coverage-validator.js';
import { CoverageEngine } from './coverage-engine.js';
import { EngineInput } from './engine-input.js';
import { estimateModel, extend, generate } from './generator.js';

/// Count constraint violations across a generated suite's positive tests.
function countPositiveViolations(result: GenerateResult, opts: GenerateOptions): number {
  const params = opts.parameters.map((p) =>
    p.invalid ? new Parameter(p.name, p.values, p.invalid) : new Parameter(p.name, p.values),
  );
  const constraints = opts.constraintExpressions.map((expr) => {
    const parsed = parseConstraint(expr, params);
    if (parsed.constraint == null) {
      throw new Error(`constraint parse failed: ${expr}`);
    }
    return parsed.constraint;
  });
  return validateConstraintReport(result.tests, constraints).violations;
}

/// Assert a generate/extend result is complete by the independent validator.
///
/// Positive coverage is recounted with validateCoverage on the value space the
/// rows address, each sub-model on the rows projected onto its parameters, and
/// every negative row is checked for exactly one invalid value and the
/// constraints. Sub-model projection ignores constraints, so the models passed
/// here do not combine the two.
function expectCompleteByValidator(result: GenerateResult, opts: GenerateOptions): void {
  const params = result.parameters;
  const constraints = opts.constraintExpressions.map((expr) => {
    const parsed = parseConstraint(expr, params);
    if (parsed.constraint == null) {
      throw new Error(`constraint parse failed: ${expr}`);
    }
    return parsed.constraint;
  });
  const report = validateCoverage(params, result.tests, opts.strength, constraints);
  expect(report.error.code).toBe(ErrorCode.Ok);
  expect(report.coverageRatio).toBe(1);
  expect(result.coverage).toBe(1);
  const rejected = new Set(report.invalidTests.map((invalid) => invalid.testIndex));
  const accepted = result.tests.filter((_, index) => !rejected.has(index));
  for (const subModel of opts.subModels) {
    const indices = params
      .map((param, index) => (subModel.parameterNames.includes(param.name) ? index : -1))
      .filter((index) => index >= 0);
    const subReport = validateCoverage(
      indices.map((index) => params[index]),
      accepted.map((test) => ({ values: indices.map((index) => test.values[index]) })),
      subModel.strength,
    );
    expect(subReport.coverageRatio).toBe(1);
  }
  for (const row of result.negativeTests) {
    expect(row.values.filter((vi, pi) => params[pi].isInvalid(vi))).toHaveLength(1);
  }
  expect(validateConstraintReport(result.negativeTests, constraints).violations).toBe(0);
}

describe('generate', () => {
  it('achieves 100% pairwise coverage for 2x2 params', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac'] },
        { name: 'browser', values: ['chrome', 'safari'] },
      ],
      strength: 2,
      seed: 42,
    });
    const result = generate(opts);
    expect(result.coverage).toBe(1.0);
    expect(result.tests.length).toBeGreaterThan(0);
    expect(result.uncovered).toHaveLength(0);

    // Cross-validate with independent validator.
    const params = opts.parameters.map((p) => new Parameter(p.name, p.values));
    const report = validateCoverage(params, result.tests, 2);
    expect(report.coverageRatio).toBe(1.0);
  });

  it('achieves 100% pairwise coverage for 3x3 params', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac', 'linux'] },
        { name: 'browser', values: ['chrome', 'firefox', 'safari'] },
        { name: 'lang', values: ['en', 'ja', 'fr'] },
      ],
      strength: 2,
      seed: 42,
    });
    const result = generate(opts);
    expect(result.coverage).toBe(1.0);
    expect(result.tests.length).toBeGreaterThan(0);

    const params = opts.parameters.map((p) => new Parameter(p.name, p.values));
    const report = validateCoverage(params, result.tests, 2);
    expect(report.coverageRatio).toBe(1.0);
  });

  it('produces identical results with the same seed (determinism)', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac', 'linux'] },
        { name: 'browser', values: ['chrome', 'firefox', 'safari'] },
      ],
      strength: 2,
      seed: 123,
    });
    const result1 = generate(opts);
    const result2 = generate(opts);

    expect(result1.tests.length).toBe(result2.tests.length);
    for (let i = 0; i < result1.tests.length; ++i) {
      expect(result1.tests[i].values).toEqual(result2.tests[i].values);
    }
  });

  it('produces different results with different seeds', () => {
    const makeOpts = (seed: number) =>
      createGenerateOptions({
        parameters: [
          { name: 'a', values: ['a1', 'a2', 'a3', 'a4'] },
          { name: 'b', values: ['b1', 'b2', 'b3', 'b4'] },
          { name: 'c', values: ['c1', 'c2', 'c3', 'c4'] },
          { name: 'd', values: ['d1', 'd2', 'd3', 'd4'] },
        ],
        strength: 2,
        seed,
      });

    const result1 = generate(makeOpts(1));
    const result2 = generate(makeOpts(999));

    // Both achieve full coverage.
    expect(result1.coverage).toBe(1.0);
    expect(result2.coverage).toBe(1.0);

    // At least one test case should differ (with high probability for 4x4x4x4).
    let anyDiff = false;
    const len = Math.min(result1.tests.length, result2.tests.length);
    for (let i = 0; i < len; ++i) {
      if (result1.tests[i].values.join(',') !== result2.tests[i].values.join(',')) {
        anyDiff = true;
        break;
      }
    }
    if (result1.tests.length !== result2.tests.length) {
      anyDiff = true;
    }
    expect(anyDiff).toBe(true);
  });

  it('respects constraints and generates no violations', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac', 'linux'] },
        { name: 'browser', values: ['chrome', 'ie', 'safari'] },
      ],
      constraintExpressions: ['IF os = mac THEN browser != ie'],
      strength: 2,
      seed: 42,
    });
    const result = generate(opts);
    expect(result.coverage).toBe(1.0);
    expect(result.warnings).toHaveLength(0);

    // Verify no test has os=mac AND browser=ie.
    // os: 0=win, 1=mac, 2=linux; browser: 0=chrome, 1=ie, 2=safari.
    for (const tc of result.tests) {
      const isMac = tc.values[0] === 1;
      const isIe = tc.values[1] === 1;
      expect(isMac && isIe).toBe(false);
    }
  });

  it('emits no constraint-violating tests for an over-constrained model', () => {
    // For some partial assignments every value of C is constraint-pruned. The
    // greedy fallback must drop the failed construction rather than emit a
    // violating value, so the output contains zero violations.
    for (let seed = 0; seed < 25; ++seed) {
      const opts = createGenerateOptions({
        parameters: [
          { name: 'A', values: ['a0', 'a1'] },
          { name: 'B', values: ['b0', 'b1'] },
          { name: 'C', values: ['c0', 'c1'] },
        ],
        constraintExpressions: [
          'IF A=a0 THEN C!=c0',
          'IF B=b1 THEN C!=c1',
          'IF A=a1 THEN C!=c1',
          'IF B=b0 THEN C!=c0',
        ],
        strength: 2,
        seed,
      });
      const result = generate(opts);
      expect(countPositiveViolations(result, opts)).toBe(0);
    }
  });

  it('emits no tests when a parameter is fully unsatisfiable', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['a0', 'a1'] },
        { name: 'C', values: ['c0', 'c1'] },
      ],
      constraintExpressions: ['C!=c0', 'C!=c1'],
      strength: 2,
      seed: 7,
    });
    const result = generate(opts);
    expect(countPositiveViolations(result, opts)).toBe(0);
    expect(result.tests).toHaveLength(0);
  });

  it('rejects a parameter with no valid values', () => {
    const result = generate(
      createGenerateOptions({
        parameters: [
          { name: 'A', values: ['a0', 'a1'], invalid: [true, true] },
          { name: 'B', values: ['b0', 'b1'] },
        ],
        strength: 2,
      }),
    );
    expect(result.error.code).toBe(ErrorCode.InvalidInput);
    expect(result.error.message).toBe("Parameter 'A' must have at least one valid value");
    expect(result.tests).toHaveLength(0);
  });

  it('sets a constraint error code when a constraint fails to parse', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['a0', 'a1'] },
        { name: 'B', values: ['b0', 'b1'] },
      ],
      constraintExpressions: ['IF nonexistent=x THEN B!=b0'],
      strength: 2,
    });
    const result = generate(opts);
    expect(result.error.code).toBe(ErrorCode.ConstraintError);
    expect(result.tests).toHaveLength(0);
  });

  it('leaves the error signal Ok on successful generation', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['a0', 'a1'] },
        { name: 'B', values: ['b0', 'b1'] },
      ],
      strength: 2,
      seed: 1,
    });
    const result = generate(opts);
    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.coverage).toBe(1.0);
  });

  it('limits test count with maxTests', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'a', values: ['a1', 'a2', 'a3', 'a4', 'a5'] },
        { name: 'b', values: ['b1', 'b2', 'b3', 'b4', 'b5'] },
        { name: 'c', values: ['c1', 'c2', 'c3', 'c4', 'c5'] },
      ],
      strength: 2,
      seed: 42,
      maxTests: 3,
    });
    const result = generate(opts);
    expect(result.tests.length).toBeLessThanOrEqual(3);
    // Coverage may be less than 1.0 due to the limit.
    expect(result.suggestions.length).toBeGreaterThan(0);
    expect(result.suggestions.every((suggestion) => suggestion.testCase.values.length === 3)).toBe(
      true,
    );
  });

  // Cross-surface parity: these warning literals must stay byte-identical to
  // the strings asserted in tests/core/generator_test.cpp.
  it('emits the canonical maxTests warning on incomplete coverage', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['a0', 'a1', 'a2', 'a3'] },
        { name: 'B', values: ['b0', 'b1', 'b2', 'b3'] },
        { name: 'C', values: ['c0', 'c1', 'c2', 'c3'] },
      ],
      strength: 2,
      seed: 42,
      maxTests: 3,
    });
    const result = generate(opts);
    expect(result.coverage).toBeLessThan(1.0);
    expect(result.warnings).toContain(
      'Generation stopped at maxTests (3) before reaching 100% coverage',
    );
  });

  it('excludes tuples that cannot extend to a satisfying assignment', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['0', '1'] },
        { name: 'B', values: ['0', '1'] },
        { name: 'C', values: ['0', '1'] },
      ],
      strength: 2,
      seed: 1,
      // The constraints interact to make (A=0, B=1) impossible to complete.
      constraintExpressions: ['IF A=0 AND B=1 THEN C!=0', 'IF A=0 AND B=1 THEN C!=1'],
    });
    const result = generate(opts);
    expect(result.error.code).toBe(0);
    expect(result.coverage).toBe(1.0);
    expect(result.uncovered).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
  });

  it('includes seed tests and extends coverage from them', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac'] },
        { name: 'browser', values: ['chrome', 'safari'] },
      ],
      strength: 2,
      seed: 42,
      seeds: [{ values: [0, 0] }, { values: [1, 1] }],
    });
    const result = generate(opts);
    expect(result.coverage).toBe(1.0);

    // Seed tests should be included in the output.
    expect(result.tests.length).toBeGreaterThanOrEqual(2);
    expect(result.tests[0].values).toEqual([0, 0]);
    expect(result.tests[1].values).toEqual([1, 1]);
  });

  it('does not count invalid or constraint-violating seeds as positive coverage', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac'] },
        { name: 'browser', values: ['chrome', 'ie'], invalid: [false, true] },
      ],
      constraintExpressions: ['IF os = mac THEN browser != chrome'],
      strength: 2,
      seed: 42,
      seeds: [
        { values: [0, 1] }, // invalid browser value
        { values: [1, 0] }, // violates constraint
      ],
    });

    const result = generate(opts);

    expect(result.coverage).toBe(1.0);
    expect(result.tests.every((tc) => tc.values[1] !== 1)).toBe(true);
    expect(result.tests.every((tc) => !(tc.values[0] === 1 && tc.values[1] === 0))).toBe(true);
    expect(result.warnings).toEqual([
      'Seed test 0 ignored: value browser=ie is marked invalid',
      'Seed test 1 ignored: violates a constraint',
    ]);
  });

  it('drops seed tests beyond maxTests', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'a', values: ['0', '1'] },
        { name: 'b', values: ['0', '1'] },
      ],
      maxTests: 1,
      seeds: [{ values: [0, 0] }, { values: [1, 1] }],
    });

    const result = generate(opts);

    expect(result.tests).toHaveLength(1);
    expect(result.tests[0].values).toEqual([0, 0]);
    expect(result.warnings).toContain(
      'Seed test count (2) exceeds maxTests (1); some seeds were dropped',
    );
  });

  it('handles sub-models with mixed strength', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac', 'linux'] },
        { name: 'browser', values: ['chrome', 'firefox'] },
        { name: 'lang', values: ['en', 'ja'] },
      ],
      strength: 2,
      seed: 42,
      subModels: [{ parameterNames: ['os', 'browser', 'lang'], strength: 3 }],
    });
    const result = generate(opts);
    expect(result.coverage).toBe(1.0);
    expect(result.warnings).toHaveLength(0);

    // With a 3-wise sub-model on all 3 params, we need full cartesian product coverage.
    // 3 * 2 * 2 = 12 combinations total.
    const params = opts.parameters.map((p) => new Parameter(p.name, p.values));
    const report = validateCoverage(params, result.tests, 3);
    expect(report.coverageRatio).toBe(1.0);
  });

  it('threads parsed constraints into class coverage', () => {
    const result = generate(
      createGenerateOptions({
        parameters: [
          { name: 'A', values: ['a0', 'a1'], equivalenceClasses: ['c0', 'c1'] },
          { name: 'B', values: ['b0', 'b1'], equivalenceClasses: ['d0', 'd1'] },
        ],
        constraintExpressions: ['IF A=a1 THEN B=b1'],
        strength: 2,
      }),
    );

    expect(result.classCoverage).toEqual({
      totalClassTuples: 3,
      coveredClassTuples: 3,
      classCoverageRatio: 1,
    });
  });

  it('generates negative tests for parameters with invalid values', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac', 'INVALID_OS'] },
        { name: 'browser', values: ['chrome', 'safari'] },
      ],
      strength: 2,
      seed: 42,
    });

    // A value is invalid only when the option carries an `invalid` array: the
    // generator passes those flags to the Parameter it builds and leaves every
    // value valid otherwise. `INVALID_OS` is a name, not a flag, so the
    // negative phase has nothing to generate from.
    const result = generate(opts);
    expect(result.negativeTests).toHaveLength(0); // No invalid values set via plain options.
    expect(result.coverage).toBe(1.0);
  });

  it('covers requested three-wise tuples containing a fixed invalid value', () => {
    const result = generate(
      createGenerateOptions({
        parameters: [
          { name: 'A', values: ['a0', 'bad'], invalid: [false, true] },
          { name: 'B', values: ['b0', 'b1'] },
          { name: 'C', values: ['c0', 'c1', 'c2'] },
        ],
        strength: 3,
      }),
    );

    const covered = new Set(
      result.negativeTests
        .filter((test) => test.values[0] === 1)
        .map((test) => `${test.values[1]}:${test.values[2]}`),
    );
    expect(covered.size).toBe(6);
    expect(result.warnings).toEqual([]);
  });

  it('chooses negative rows by coverage gain', () => {
    // Each invalid value needs about validValues^(t-1) rows rather than one row
    // per uncovered tuple.
    const paramCount = 10;
    const validValues = 3;
    const opts = createGenerateOptions({
      parameters: Array.from({ length: paramCount }, (_, pi) => ({
        name: `P${pi}`,
        values: [`P${pi}a`, `P${pi}b`, `P${pi}c`, `P${pi}bad`],
        invalid: [false, false, false, true],
      })),
      strength: 2,
      seed: 42,
    });

    const result = generate(opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    expectCompleteByValidator(result, opts);
    expect(result.negativeCoverage?.coverageRatio).toBe(1);
    // Each invalid value needs at least validValues rows; allow three times that.
    expect(result.negativeTests.length).toBeLessThanOrEqual(3 * validValues * paramCount);
  });

  it('deterministically completes four-wise negative coverage for every seed', () => {
    for (const seed of [0, 1, 42, 999]) {
      const result = generate(
        createGenerateOptions({
          parameters: [
            { name: 'A', values: ['a0', 'bad'], invalid: [false, true] },
            { name: 'B', values: ['b0', 'b1', 'b2'] },
            { name: 'C', values: ['c0', 'c1', 'c2'] },
            { name: 'D', values: ['d0', 'd1', 'd2'] },
          ],
          strength: 4,
          seed,
        }),
      );
      expect(result.error.code).toBe(ErrorCode.Ok);
      expect(result.negativeTests).toHaveLength(27);
      expect(result.negativeCoverage).toEqual({
        totalTuples: 27,
        coveredTuples: 27,
        omittedTuples: 0,
        coverageRatio: 1,
      });
    }
  });

  it('caps positive and negative tests together at maxTests', () => {
    const result = generate(
      createGenerateOptions({
        parameters: [
          { name: 'A', values: ['a0', 'bad'], invalid: [false, true] },
          { name: 'B', values: ['b0', 'b1'] },
        ],
        strength: 2,
        maxTests: 3,
      }),
    );
    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.tests).toHaveLength(2);
    expect(result.negativeTests).toHaveLength(1);
    expect(result.stats.testCount).toBe(3);
    expect(result.negativeCoverage).toEqual({
      totalTuples: 2,
      coveredTuples: 1,
      omittedTuples: 1,
      coverageRatio: 0.5,
    });
    expect(result.warnings).toContain(
      'Negative generation stopped at maxTests (3) before reaching full coverage',
    );
  });

  it('emits a single-fault negative example for one parameter', () => {
    const result = generate(
      createGenerateOptions({
        parameters: [{ name: 'A', values: ['valid', 'bad'], invalid: [false, true] }],
        strength: 1,
      }),
    );
    expect(result.negativeTests).toEqual([{ values: [1] }]);
  });

  it('warns when an invalid value cannot satisfy constraints', () => {
    const result = generate(
      createGenerateOptions({
        parameters: [
          { name: 'A', values: ['valid', 'bad'], invalid: [false, true] },
          { name: 'B', values: ['b0', 'b1'] },
        ],
        strength: 2,
        constraintExpressions: ['A!=bad'],
      }),
    );
    expect(result.negativeTests).toEqual([]);
    // Nothing containing A=bad is feasible, so there is no shortfall to report:
    // the warning states that fact instead of claiming an unmet target. The
    // metrics say the same thing, which is what makes the two readable together.
    expect(result.warnings).toContain('No feasible negative coverage target for A=bad');
    expect(result.warnings).not.toContain('Negative coverage incomplete for A=bad');
    expect(result.negativeCoverage?.totalTuples).toBe(0);
    expect(result.negativeCoverage?.omittedTuples).toBe(0);
  });

  it('never claims a shortfall the negative metrics do not show', () => {
    const claimsIncompleteness = (warnings: string[]): boolean =>
      warnings.some((warning) => warning.startsWith('Negative coverage incomplete for '));

    // Every single-fault combination for the invalid value is forbidden.
    const noTarget = generate(
      createGenerateOptions({
        parameters: [
          { name: 'A', values: ['valid', 'bad'], invalid: [false, true] },
          { name: 'B', values: ['b0', 'b1'] },
        ],
        strength: 2,
        constraintExpressions: ['A!=bad'],
      }),
    );
    expect(noTarget.negativeCoverage?.omittedTuples).toBe(0);
    expect(noTarget.negativeCoverage?.coverageRatio).toBe(1);
    expect(claimsIncompleteness(noTarget.warnings)).toBe(false);

    // maxTests stops negative generation with feasible targets still uncovered.
    const truncated = generate(
      createGenerateOptions({
        parameters: [
          { name: 'A', values: ['valid', 'bad'], invalid: [false, true] },
          { name: 'B', values: ['b0', 'b1', 'b2'] },
        ],
        strength: 2,
        maxTests: 2,
      }),
    );
    expect(claimsIncompleteness(truncated.warnings)).toBe(true);
    expect(truncated.negativeCoverage?.omittedTuples).toBeGreaterThan(0);
    expect(truncated.negativeCoverage?.coverageRatio).toBeLessThan(1);
  });
});

describe('overlapping sub-model diagnostics', () => {
  /// Build the model used below: four three-valued parameters, pairwise, plus a
  /// sub-model that repeats the same strength over three of them so both engines
  /// enumerate the same pairs.
  function overlappingSubModelOptions(): GenerateOptions {
    return createGenerateOptions({
      parameters: [
        { name: 'A', values: ['a0', 'a1', 'a2'] },
        { name: 'B', values: ['b0', 'b1', 'b2'] },
        { name: 'C', values: ['c0', 'c1', 'c2'] },
        { name: 'D', values: ['d0', 'd1', 'd2'] },
      ],
      strength: 2,
      seed: 42,
      subModels: [{ parameterNames: ['A', 'B', 'C'], strength: 2 }],
    });
  }

  /// Number of distinct (parameter index, value index) tuples in the list.
  function distinctTupleCount(uncovered: GenerateResult['uncovered']): number {
    return new Set(
      uncovered.map((ut) => (ut.indices ?? []).map(([pi, vi]) => `${pi}:${vi}`).join(',')),
    ).size;
  }

  it('counts each uncovered tuple once', () => {
    const opts = overlappingSubModelOptions();
    opts.maxTests = 3;

    const result = generate(opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.coverage).toBeLessThan(1);

    // The engines together report more shortfall than the model actually has:
    // stats sums the engines, while uncoveredCount describes their union.
    const summedShortfall = result.stats.totalTuples - result.stats.coveredTuples;
    expect(result.uncoveredCount).toBeLessThan(summedShortfall);

    // Every distinct tuple fits in the diagnostic budget for a model this small,
    // so the list is exactly the union and nothing is omitted.
    expect(result.uncovered).toHaveLength(result.uncoveredCount);
    expect(distinctTupleCount(result.uncovered)).toBe(result.uncovered.length);
    expect(result.omittedUncovered).toBe(0);

    // 6 parameter pairs x 9 value pairs, less the 6 pairs each of the 3 tests covers.
    expect(result.uncoveredCount).toBe(36);
    expect(summedShortfall).toBe(54);

    // One suggestion per distinct tuple; the same test is never proposed twice.
    const descriptions = result.suggestions.map((s) => s.description);
    expect(new Set(descriptions).size).toBe(descriptions.length);
    expect(result.suggestions).toHaveLength(result.uncovered.length);
  });

  it('reports no shortfall when the suite is complete', () => {
    const result = generate(overlappingSubModelOptions());

    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.coverage).toBe(1);
    expect(result.uncovered).toHaveLength(0);
    expect(result.uncoveredCount).toBe(0);
    expect(result.omittedUncovered).toBe(0);
    expect(result.suggestions).toHaveLength(0);
  });

  it('spends the diagnostic budget on distinct tuples', () => {
    const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'];
    const result = generate(
      createGenerateOptions({
        parameters: names.map((name) => ({ name, values: ['0', '1', '2', '3', '4', '5'] })),
        strength: 2,
        seed: 7,
        maxTests: 1,
        subModels: [{ parameterNames: names.slice(0, 8), strength: 2 }],
      }),
    );

    expect(result.error.code).toBe(ErrorCode.Ok);
    // C(9,2) * 36 pairs, less the 36 the single test covers.
    expect(result.uncoveredCount).toBe(1260);
    expect(result.uncoveredCount).toBeLessThan(
      result.stats.totalTuples - result.stats.coveredTuples,
    );

    // The truncated list is full and holds no repeats, so the budget was spent
    // entirely on interactions the user has not seen yet.
    expect(result.uncovered).toHaveLength(MAX_DIAGNOSTIC_TUPLES);
    expect(distinctTupleCount(result.uncovered)).toBe(result.uncovered.length);
    expect(result.omittedUncovered).toBe(result.uncoveredCount - result.uncovered.length);
  });

  it('never asks an engine for more readable tuples than the budget', () => {
    // The readable form of a tuple is only ever built for the report, so no call
    // path may size it by the shortfall: a large model would otherwise build one
    // object per missing tuple just to count them.
    const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'];
    const requested: number[] = [];
    const original = CoverageEngine.prototype.getUncoveredTuples;
    CoverageEngine.prototype.getUncoveredTuples = function (
      params: Parameter[],
      limit = MAX_DIAGNOSTIC_TUPLES,
    ) {
      requested.push(limit);
      return original.call(this, params, limit);
    };
    let result: GenerateResult;
    try {
      result = generate(
        createGenerateOptions({
          parameters: names.map((name) => ({ name, values: ['0', '1', '2', '3', '4', '5'] })),
          strength: 2,
          seed: 7,
          maxTests: 1,
          subModels: [{ parameterNames: names.slice(0, 8), strength: 2 }],
        }),
      );
    } finally {
      CoverageEngine.prototype.getUncoveredTuples = original;
    }

    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.uncoveredCount).toBeGreaterThan(MAX_DIAGNOSTIC_TUPLES);
    expect(requested.length).toBeGreaterThan(0);
    for (const limit of requested) {
      expect(limit).toBeLessThanOrEqual(MAX_DIAGNOSTIC_TUPLES);
    }
  });
});

describe('generate edge cases', () => {
  it('rejects strength=0', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'a', values: ['a1', 'a2', 'a3'] },
        { name: 'b', values: ['b1', 'b2', 'b3'] },
        { name: 'c', values: ['c1', 'c2', 'c3'] },
      ],
      strength: 0,
      seed: 42,
    });
    const result = generate(opts);
    expect(result.error.code).toBe(3);
    expect(result.tests).toHaveLength(0);
    expect(result.stats.totalTuples).toBe(0);
    expect(result.uncovered).toHaveLength(0);
  });
});

describe('warning text for a structured failure', () => {
  const parameters = [
    { name: 'A', values: ['0', '1'] },
    { name: 'B', values: ['0', '1'] },
  ];

  it('leaves no separator behind when the failure has no detail', () => {
    const result = generate(
      createGenerateOptions({
        parameters,
        // An unterminated string literal is reported with no detail.
        constraintExpressions: ['A = "0'],
      }),
    );

    expect(result.error.code).not.toBe(ErrorCode.Ok);
    expect(result.error.detail).toBe('');
    expect(result.warnings[0]).toBe(result.error.message);
    expect(result.warnings[0].endsWith(': ')).toBe(false);
  });

  it('keeps the detail when the failure has one', () => {
    const result = generate(
      createGenerateOptions({
        parameters,
        constraintExpressions: ['A = 0', 'A != 0'],
      }),
    );

    expect(result.error.code).not.toBe(ErrorCode.Ok);
    expect(result.error.detail).not.toBe('');
    expect(result.warnings[0]).toBe(`${result.error.message}: ${result.error.detail}`);
  });
});

describe('semantic validation', () => {
  const parameters = [
    { name: 'A', values: ['0', '1'] },
    { name: 'B', values: ['0', '1'] },
  ];

  it('rejects metadata length mismatch', () => {
    const result = generate(
      createGenerateOptions({
        parameters: [{ name: 'A', values: ['0', '1'], invalid: [false] }, parameters[1]],
      }),
    );
    expect(result.error.code).toBe(3);
  });

  it('rejects duplicate sub-model parameters', () => {
    const result = generate(
      createGenerateOptions({
        parameters,
        subModels: [{ parameterNames: ['A', 'A'], strength: 2 }],
      }),
    );
    expect(result.error.code).toBe(3);
  });

  it('rejects non-finite weights and out-of-domain seeds', () => {
    expect(
      generate(
        createGenerateOptions({
          parameters,
          weights: { entries: { A: { '0': Number.POSITIVE_INFINITY } } },
        }),
      ).error.code,
    ).toBe(3);
    expect(generate(createGenerateOptions({ parameters, seed: 0x1_0000_0000 })).error.code).toBe(3);
  });

  it('returns a structured estimate error', () => {
    const stats = estimateModel(
      createGenerateOptions({ parameters: [{ name: 'A', values: ['0', '1'] }], strength: 2 }),
    );
    expect(stats.error.code).toBe(3);
  });
});

describe('boundary expansion', () => {
  it('returns the effective parameters and remaps seed indices by value identity', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'score', values: ['50', '0'] },
        { name: 'status', values: ['pass', 'fail'] },
      ],
      boundaryConfigs: {
        score: { type: BoundaryType.Integer, minValue: 0, maxValue: 100, step: 1 },
      },
      seeds: [{ values: [0, 0] }],
    });
    const result = generate(opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    const remapped = resolveValueName(result.parameters[0], '50');
    expect(result.tests[0].values[0]).toBe(remapped);
    expect(result.parameters[0].values[result.tests[0].values[0]]).toBe('50');
    expect(opts.seeds).toEqual([{ values: [0, 0] }]);
  });

  it('remaps repeated seed values with one identity lookup per declared index', () => {
    const wideValues = Array.from({ length: 1000 }, (_, index) => `v${index}`);
    const optionsFor = (seedCount: number) =>
      createGenerateOptions({
        parameters: [
          { name: 'n', values: ['5'] },
          { name: 'wide', values: wideValues },
        ],
        boundaryConfigs: {
          n: { type: BoundaryType.Integer, minValue: 4, maxValue: 6, step: 1 },
        },
        strength: 1,
        seeds: Array.from({ length: seedCount }, () => ({ values: [0, 999] })),
      });
    const lookup = vi.spyOn(ValueResolver.prototype, 'resolve');

    const one = EngineInput.accept(optionsFor(1), [], NO_CHARGED_TEXT);
    expect(one.error.code).toBe(ErrorCode.Ok);
    const oneRowLookups = lookup.mock.calls.length;
    expect(oneRowLookups).toBe(2);
    lookup.mockClear();

    const many = EngineInput.accept(optionsFor(100), [], NO_CHARGED_TEXT);
    expect(many.error.code).toBe(ErrorCode.Ok);
    expect(lookup.mock.calls.length).toBe(oneRowLookups);
    expect(many.input?.seedRows).toHaveLength(100);
    expect(many.input?.seedRows.every((row) => row.test.values[1] === 999)).toBe(true);
    lookup.mockRestore();
  });

  it('does not let expansion make an out-of-range declared seed index valid', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'n', values: ['5'] },
        { name: 'os', values: ['win', 'mac'] },
      ],
      boundaryConfigs: {
        n: { type: BoundaryType.Integer, minValue: 4, maxValue: 6, step: 1 },
      },
      strength: 2,
      seeds: [{ values: [1, 0] }],
    });

    const result = generate(opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.warnings).toContain(
      'Seed test 0 ignored: value index 1 is out of range for parameter n',
    );
    expect(opts.seeds).toEqual([{ values: [1, 0] }]);
  });

  it('preserves seed diagnostic order when expansion snapshots a later bad index', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['bad', 'good'], invalid: [true, false] },
        { name: 'n', values: ['5'] },
      ],
      boundaryConfigs: {
        n: { type: BoundaryType.Integer, minValue: 4, maxValue: 6, step: 1 },
      },
      strength: 2,
      seeds: [{ values: [0, 1] }],
    });

    const result = generate(opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.warnings).toContain('Seed test 0 ignored: value A=bad is marked invalid');
  });

  it('keeps an out-of-range seed invalid when the declared domain is empty', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'n', values: [] },
        { name: 'os', values: ['win', 'mac'] },
      ],
      boundaryConfigs: {
        n: { type: BoundaryType.Integer, minValue: 4, maxValue: 6, step: 1 },
      },
      strength: 2,
      seeds: [{ values: [0, 0] }],
    });

    const result = generate(opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.warnings).toContain(
      'Seed test 0 ignored: value index 0 is out of range for parameter n',
    );
    expect(opts.seeds).toEqual([{ values: [0, 0] }]);
  });

  it('preserves strict existing rows that expansion cannot validate', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'n', values: ['5'] },
        { name: 'os', values: ['win', 'mac'] },
      ],
      boundaryConfigs: {
        n: { type: BoundaryType.Integer, minValue: 4, maxValue: 6, step: 1 },
      },
      strength: 2,
    });
    const existing = [{ values: [1, 0] }, { values: [UNASSIGNED, 1] }, { values: [0, UNASSIGNED] }];

    const result = extend(existing, opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    // Index 1 named no declared value; in the expanded list it would read as 4.
    expect(result.tests[0]).toEqual({ values: [UNASSIGNED, 0] });
    expect(result.tests[1]).toEqual(existing[1]);
    expect(result.parameters[0].values[result.tests[2].values[0]]).toBe('5');
    expect(result.tests[2].values[1]).toBe(UNASSIGNED);
    expect(result.warnings).toContain(
      'Existing test 0 preserved but excluded from coverage: value index 1 is out of range for parameter n',
    );
    expect(result.warnings).toContain(
      'Existing test 1 preserved but excluded from coverage: no value recorded for parameter n',
    );
    expect(result.warnings).toContain(
      'Existing test 2 preserved but excluded from coverage: no value recorded for parameter os',
    );
  });

  it('decides value identity by the shared numeric grammar, not by coercion', () => {
    // ' 5' and '0x10' are text under the shared decimal grammar, so expansion
    // leaves them alone; only '5.0' is a number and dedups against the generated
    // 5. Number() coercion accepts leading whitespace and hex, so deciding
    // identity with it would fold two of these rows onto a generated value the
    // C++ core keeps them distinct from.
    const spellings = [' 5', '0x10', '5.0', 'five'];
    const result = generate(
      createGenerateOptions({
        parameters: [
          { name: 'n', values: spellings },
          { name: 'os', values: ['win', 'mac'] },
        ],
        boundaryConfigs: {
          n: { type: BoundaryType.Integer, minValue: 4, maxValue: 6, step: 1 },
        },
        seeds: spellings.map((_, index) => ({ values: [index, 0] })),
      }),
    );

    expect(result.error.code).toBe(ErrorCode.Ok);
    const expanded = result.parameters[0];
    // '5.0' is the only number, so it absorbs the generated 5 and keeps its own
    // spelling; the other three are carried over as text.
    expect(expanded.values).toEqual(['3', '4', '5.0', '6', '7', ' 5', '0x10', 'five']);
    // Every recorded row still addresses the value it was written against.
    spellings.forEach((spelling, index) => {
      expect(expanded.values[result.tests[index].values[0]]).toBe(spelling);
    });
  });

  it('rejects non-finite expansion and duplicate numeric identities', () => {
    const base = {
      parameters: [
        { name: 'score', values: ['1', '1.0'] },
        { name: 'status', values: ['pass', 'fail'] },
      ],
      boundaryConfigs: {
        score: { type: BoundaryType.Float, minValue: 0, maxValue: 1, step: 0.5 },
      },
    };
    expect(generate(createGenerateOptions(base)).error.code).toBe(ErrorCode.InvalidInput);
    expect(
      generate(
        createGenerateOptions({
          ...base,
          parameters: [
            { name: 'score', values: ['1'] },
            { name: 'status', values: ['pass', 'fail'] },
          ],
          boundaryConfigs: {
            score: {
              type: BoundaryType.Float,
              minValue: Number.MAX_VALUE,
              maxValue: Number.MAX_VALUE,
              step: Number.MAX_VALUE,
            },
          },
        }),
      ).error.code,
    ).toBe(ErrorCode.InvalidInput);
  });

  it('keeps per-value aliases and equivalence classes on retained values', () => {
    const result = generate(
      createGenerateOptions({
        parameters: [
          { name: 'n', values: ['5'], aliases: [['five']], equivalenceClasses: ['mid'] },
          { name: 'os', values: ['win', 'mac'], equivalenceClasses: ['desktop', 'laptop'] },
        ],
        boundaryConfigs: {
          n: { type: BoundaryType.Integer, minValue: 4, maxValue: 6, step: 1 },
        },
        constraintExpressions: ['IF n=five THEN os!=mac'],
        strength: 2,
      }),
    );

    expect(result.error.code).toBe(ErrorCode.Ok);
    const n = result.parameters[0];
    // Expansion regenerates the value set around the range, and the spelled-out
    // value survives it carrying the metadata it was declared with.
    expect(n.values).toEqual(['3', '4', '5', '6', '7']);
    const five = resolveValueName(n, '5');
    expect(n.aliases(five)).toEqual(['five']);
    expect(n.equivalenceClass(five)).toBe('mid');
    // Values the range generated have no metadata of their own.
    expect(n.aliases(resolveValueName(n, '3'))).toEqual([]);
    expect(n.equivalenceClass(resolveValueName(n, '3'))).toBe('');
    // The alias still resolves, so a constraint written against it parses.
    expect(resolveValueName(n, 'five')).toBe(five);
    expect(result.classCoverage).toBeDefined();
    expect(result.classCoverage?.totalClassTuples).toBeGreaterThan(0);
  });

  it('rejects a value set that expansion makes ambiguous', () => {
    const result = generate(
      createGenerateOptions({
        parameters: [
          { name: 'n', values: ['10'], aliases: [['5']] },
          { name: 'os', values: ['win', 'mac'] },
        ],
        boundaryConfigs: {
          n: { type: BoundaryType.Integer, minValue: 4, maxValue: 6, step: 1 },
        },
        strength: 2,
      }),
    );

    // '5' is unambiguous before expansion and collides with a generated value
    // after it, so the collection is judged again on the expanded value space.
    // Message text is byte-identical to the C++ core and CLI.
    expect(result.error.code).toBe(ErrorCode.InvalidInput);
    expect(result.error.message).toBe("Ambiguous value or alias '5' in parameter 'n'");
  });
});

describe('extend', () => {
  it('extends an existing test suite to achieve full coverage', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac'] },
        { name: 'browser', values: ['chrome', 'safari'] },
      ],
      strength: 2,
      seed: 42,
    });

    // Start with partial coverage.
    const existing = [{ values: [0, 0] }]; // Only (win, chrome).
    const result = extend(existing, opts);
    expect(result.coverage).toBe(1.0);

    // Existing test should be first.
    expect(result.tests[0].values).toEqual([0, 0]);
    expect(result.tests.length).toBeGreaterThanOrEqual(2);
  });

  it('preserves invalid existing rows as a prefix without counting them toward coverage', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['0', '1'] },
        { name: 'B', values: ['0', '1'] },
      ],
      constraintExpressions: ['IF A=1 THEN B=1'],
      strength: 2,
    });
    const existing = [{ values: [1, 0] }, { values: [0] }, { values: [0, 99] }];

    const result = extend(existing, opts);

    expect(result.error.code).toBe(0);
    expect(result.tests.slice(0, existing.length)).toEqual(existing);
    expect(result.coverage).toBe(1);
    expect(result.stats.coveredTuples).toBe(result.stats.totalTuples);
    expect(result.warnings.filter((w) => w.includes('preserved but excluded'))).toHaveLength(3);
  });

  it('keeps option seeds after the existing prefix', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['0', '1'] },
        { name: 'B', values: ['0', '1'] },
      ],
      seeds: [{ values: [1, 1] }],
    });

    const result = extend([{ values: [0, 0] }], opts);

    expect(result.tests.slice(0, 2)).toEqual([{ values: [0, 0] }, { values: [1, 1] }]);
  });

  it('names existing and seed counts separately when preserved rows overrun maxTests', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'a', values: ['0', '1'] },
        { name: 'b', values: ['0', '1'] },
      ],
      maxTests: 4,
      seeds: [{ values: [0, 1] }, { values: [1, 0] }],
    });
    const existing = [{ values: [0, 0] }, { values: [1, 1] }, { values: [0, 0] }];

    const result = extend(existing, opts);

    expect(result.warnings).toContain(
      'Existing and seed test count (3 existing + 2 seed) exceeds maxTests (4); some seeds were dropped',
    );
  });

  it('rejects maxTests below the existing row count', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['0', '1'] },
        { name: 'B', values: ['0', '1'] },
      ],
      maxTests: 1,
    });

    const result = extend([{ values: [0, 0] }, { values: [1, 1] }], opts);

    expect(result.error.code).toBe(ErrorCode.InvalidInput);
    expect(result.error.message).toContain('existing test count');
    expect(result.tests).toEqual([]);
  });

  it('reaches full coverage by the validator on a constrained model', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac', 'linux'] },
        { name: 'browser', values: ['chrome', 'firefox', 'safari'] },
        { name: 'arch', values: ['x64', 'arm'] },
      ],
      constraintExpressions: ['IF os=mac THEN browser!=chrome', 'IF arch=arm THEN os!=win'],
      strength: 2,
      seed: 5,
    });
    const existing = [{ values: [1, 2, 1] }, { values: [0, 0, 0] }];

    const result = extend(existing, opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.tests.slice(0, existing.length)).toEqual(existing);
    expectCompleteByValidator(result, opts);
  });

  it('reaches full coverage by the validator on every sub-model', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['a0', 'a1', 'a2'] },
        { name: 'B', values: ['b0', 'b1', 'b2'] },
        { name: 'C', values: ['c0', 'c1'] },
        { name: 'D', values: ['d0', 'd1'] },
      ],
      subModels: [{ parameterNames: ['A', 'B', 'C'], strength: 3 }],
      strength: 2,
      seed: 9,
    });
    const existing = [{ values: [0, 0, 0, 0] }, { values: [1, 2, 1, 0] }];

    const result = extend(existing, opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.tests.slice(0, existing.length)).toEqual(existing);
    expectCompleteByValidator(result, opts);
  });

  it('appends nothing to a suite that is already complete', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac', 'linux'] },
        { name: 'browser', values: ['chrome', 'firefox'] },
        { name: 'arch', values: ['x64', 'arm'] },
      ],
      constraintExpressions: ['IF os=mac THEN arch=arm'],
      strength: 2,
      seed: 11,
    });
    const generated = generate(opts);
    expectCompleteByValidator(generated, opts);

    const result = extend(generated.tests, opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.tests).toEqual(generated.tests);
    expectCompleteByValidator(result, opts);
  });

  it('holds existing and seed rows to one row limit and names them together', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['0', '1'] },
        { name: 'B', values: ['0', '1'] },
      ],
      seeds: Array.from({ length: 50000 }, () => ({ values: [1, 1] })),
    });
    const existing = Array.from({ length: 60000 }, () => ({ values: [0, 0] }));

    const result = extend(existing, opts);

    expect(result.error.code).toBe(ErrorCode.InvalidInput);
    expect(result.error.message).toBe(
      'Existing and seed test count 110000 exceeds maximum of 100000',
    );
  });

  it('does not read an out-of-range preserved index as an expanded value', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'n', values: ['5'] },
        { name: 'os', values: ['win', 'mac'], equivalenceClasses: ['desktop', 'apple'] },
      ],
      boundaryConfigs: {
        n: { type: BoundaryType.Integer, minValue: 4, maxValue: 6, step: 1 },
      },
      strength: 2,
      maxTests: 1,
    });

    const result = extend([{ values: [1, 1] }], opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.tests).toHaveLength(1);
    expect(result.tests[0].values).toEqual([UNASSIGNED, 1]);
    expect(result.classCoverage?.coveredClassTuples).toBe(0);
  });

  it('does not charge rows a surface already counted', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['0', '1'] },
        { name: 'B', values: ['0', '1'] },
      ],
    });
    const existing = Array.from({ length: 20 }, () => ({
      values: [UNASSIGNED, 0],
      unresolved: ['9'.repeat(60000), undefined],
    }));

    const uncounted = extend(existing, opts);
    expect(uncounted.error.code).toBe(ErrorCode.InvalidInput);

    const counted = extend(existing, opts, ExtendMode.Strict, { bytes: 0, rowsCounted: true });
    expect(counted.error.code).toBe(ErrorCode.Ok);
    expect(counted.tests.length).toBeGreaterThanOrEqual(existing.length);
    expectCompleteByValidator(counted, opts);
  });

  it('credits a preserved single-fault row instead of emitting it again', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['a1', 'a2', 'bad'], invalid: [false, false, true] },
        { name: 'B', values: ['b1', 'b2'] },
        { name: 'C', values: ['c1', 'c2'] },
      ],
      strength: 3,
      seed: 4,
    });
    const singleFault = { values: [2, 0, 0] };

    const result = extend([singleFault], opts);

    expect(result.error.code).toBe(ErrorCode.Ok);
    expect(result.tests[0]).toEqual(singleFault);
    expect(result.warnings).toContain(
      'Existing test 0 preserved but excluded from coverage: value A=bad is marked invalid',
    );
    expect(result.negativeTests.map((row) => row.values)).not.toContainEqual(singleFault.values);
    expect(result.negativeCoverage?.coverageRatio).toBe(1);
    expectCompleteByValidator(result, opts);
  });
});

describe('estimateModel', () => {
  it('returns correct model statistics', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac', 'linux'] },
        { name: 'browser', values: ['chrome', 'firefox', 'safari'] },
      ],
      strength: 2,
      seed: 0,
    });
    const stats = estimateModel(opts);

    expect(stats.parameterCount).toBe(2);
    expect(stats.totalValues).toBe(6);
    expect(stats.strength).toBe(2);
    // C(2,2) * 3*3 = 9 tuples.
    expect(stats.totalTuples).toBe(9);
    expect(stats.estimatedTests).toBeGreaterThan(0);
    expect(stats.parameters).toHaveLength(2);
    expect(stats.parameters[0].name).toBe('os');
    expect(stats.parameters[0].valueCount).toBe(3);
    expect(stats.parameters[1].name).toBe('browser');
    expect(stats.parameters[1].valueCount).toBe(3);
  });

  it('rejects malformed constraints like generation does', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['0', '1'] },
        { name: 'B', values: ['0', '1'] },
      ],
      constraintExpressions: ['unknown = 0'],
    });
    expect(estimateModel(opts).error.code).toBe(ErrorCode.ConstraintError);
  });

  it('returns correct stats for larger model', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'a', values: ['a1', 'a2'] },
        { name: 'b', values: ['b1', 'b2'] },
        { name: 'c', values: ['c1', 'c2'] },
      ],
      strength: 2,
    });
    const stats = estimateModel(opts);

    expect(stats.parameterCount).toBe(3);
    expect(stats.totalValues).toBe(6);
    // C(3,2) * 2*2 = 3 * 4 = 12 tuples.
    expect(stats.totalTuples).toBe(12);
  });

  it('includes sub-model tuples using the same definition as generation', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['0', '1'] },
        { name: 'B', values: ['0', '1'] },
        { name: 'C', values: ['0', '1'] },
      ],
      strength: 2,
      subModels: [{ parameterNames: ['A', 'B', 'C'], strength: 3 }],
    });

    const stats = estimateModel(opts);
    const generated = generate(opts);

    expect(stats.error.code).toBe(ErrorCode.Ok);
    expect(stats.totalTuples).toBe(20);
    expect(generated.stats.totalTuples).toBe(stats.totalTuples);
  });

  it('returns tuple explosion when combined sub-model work exceeds the budget', () => {
    const values = Array.from({ length: 3000 }, (_, index) => `${index}`);
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values },
        { name: 'B', values },
      ],
      strength: 2,
      subModels: [{ parameterNames: ['A', 'B'], strength: 2 }],
    });

    expect(estimateModel(opts).error.code).toBe(ErrorCode.TupleExplosion);
    expect(generate(opts).error.code).toBe(ErrorCode.TupleExplosion);
  });

  // Cross-surface parity: these clamped estimates must match the pinned values
  // in tests/core/generator_test.cpp.
  it('rejects a degenerate estimate above the tuple budget', () => {
    const thousand = Array.from({ length: 1000 }, (_, index) => `${index}`);
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: thousand },
        { name: 'B', values: thousand },
        { name: 'C', values: thousand },
        { name: 'D', values: thousand },
      ],
      strength: 4, // parameterCount === strength -> product path.
    });
    const stats = estimateModel(opts);
    expect(stats.error.code).toBe(ErrorCode.TupleExplosion);
    expect(stats.estimatedTests).toBe(0);
  });

  it('rejects a large non-degenerate model identically to the native surface', () => {
    const thousand = Array.from({ length: 1000 }, (_, index) => `${index}`);
    const opts = createGenerateOptions({
      parameters: [
        { name: 'p0', values: thousand },
        { name: 'p1', values: thousand },
        { name: 'p2', values: thousand },
        { name: 'p3', values: thousand },
        { name: 'p4', values: thousand },
      ],
      strength: 3, // parameterCount(5) > strength(3) -> estimate path.
    });
    const stats = estimateModel(opts);
    expect(stats.error.code).toBe(ErrorCode.TupleExplosion);
    expect(stats.estimatedTests).toBe(0);
  });
});

describe('generate completion phase (coverage completeness)', () => {
  it('reaches 100% coverage at strength === parameter count for every seed', () => {
    // Greedy construction alone stalls here and used to finish below 100%.
    // The deterministic completion phase must close every feasible tuple.
    for (let seed = 1; seed <= 10; ++seed) {
      const opts = createGenerateOptions({
        parameters: [
          { name: 'A', values: ['a0', 'a1', 'a2', 'a3'] },
          { name: 'B', values: ['b0', 'b1', 'b2', 'b3'] },
          { name: 'C', values: ['c0', 'c1', 'c2', 'c3'] },
          { name: 'D', values: ['d0', 'd1', 'd2', 'd3'] },
        ],
        strength: 4,
        seed,
      });
      const result = generate(opts);
      expect(result.coverage).toBe(1.0);
      expect(result.uncovered).toHaveLength(0);
      // t === n is the full cross product: exactly 4^4 distinct tests.
      expect(result.tests).toHaveLength(256);
      const report = validateCoverage(
        opts.parameters.map((p) => new Parameter(p.name, p.values)),
        result.tests,
        4,
      );
      expect(report.coverageRatio).toBe(1.0);
    }
  });

  it('reaches 100% coverage for high strength on a mixed model', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'A', values: ['a0', 'a1', 'a2'] },
        { name: 'B', values: ['b0', 'b1', 'b2'] },
        { name: 'C', values: ['c0', 'c1'] },
        { name: 'D', values: ['d0', 'd1', 'd2'] },
        { name: 'E', values: ['e0', 'e1'] },
      ],
      strength: 4,
      seed: 3,
    });
    const result = generate(opts);
    expect(result.coverage).toBe(1.0);
    expect(result.uncovered).toHaveLength(0);
  });

  it('accepts/rejects integer boundary endpoints on the safe-integer rule', () => {
    const makeOpts = (maxValue: number) => {
      const opts = createGenerateOptions({
        parameters: [
          { name: 'n', values: [] },
          { name: 'other', values: ['a', 'b'] },
        ],
        strength: 2,
      });
      opts.boundaryConfigs = {
        n: { type: BoundaryType.Integer, minValue: 0, maxValue, step: 1 },
      };
      return opts;
    };
    // Within the safe-integer range: accepted.
    expect(generate(makeOpts(1000)).error.code).toBe(ErrorCode.Ok);
    // Beyond 2^53: rejected as invalid input (parity with the native surface).
    expect(generate(makeOpts(1e18)).error.code).toBe(ErrorCode.InvalidInput);
  });

  it('terminates with a constraint error on a hard contradictory model', () => {
    // Pigeonhole: 12 binary parameters forced pairwise-distinct is unsatisfiable
    // and drives exponential backtracking. The node-bounded search must return a
    // constraint error in finite time instead of hanging.
    const n = 12;
    const parameters = Array.from({ length: n }, (_, i) => ({
      name: `p${i}`,
      values: ['0', '1'],
    }));
    const constraintExpressions: string[] = [];
    for (let i = 0; i < n; ++i) {
      for (let j = i + 1; j < n; ++j) {
        constraintExpressions.push(`IF p${i}=0 THEN p${j}!=0`);
        constraintExpressions.push(`IF p${i}=1 THEN p${j}!=1`);
      }
    }
    const opts = createGenerateOptions({ parameters, strength: 2, constraintExpressions });
    const result = generate(opts);
    expect(result.error.code).toBe(ErrorCode.ConstraintError);
    expect(result.tests).toHaveLength(0);
  });

  it('reaches 100% coverage under constraints that stall greedy', () => {
    const opts = createGenerateOptions({
      parameters: [
        { name: 'os', values: ['win', 'mac', 'linux'] },
        { name: 'browser', values: ['chrome', 'safari', 'edge'] },
        { name: 'arch', values: ['x86', 'arm'] },
      ],
      strength: 2,
      seed: 5,
      constraintExpressions: ['IF os=mac THEN browser!=edge', 'IF os=win THEN browser!=safari'],
    });
    const result = generate(opts);
    expect(result.coverage).toBe(1.0);
    expect(result.uncovered).toHaveLength(0);
    expect(countPositiveViolations(result, opts)).toBe(0);
  });
});

describe('acceptance at the engine entry', () => {
  /// A model whose weights name a value only boundary expansion produces.
  function boundaryWeightModel(): GenerateOptions {
    return createGenerateOptions({
      parameters: [
        { name: 'age', values: ['50'] },
        { name: 'plan', values: ['free', 'pro'] },
      ],
      boundaryConfigs: { age: { type: BoundaryType.Integer, minValue: 0, maxValue: 10, step: 1 } },
      // Expansion around [0, 10] puts '1' in the value list; the declared list does not.
      weights: { entries: { age: { '1': 3 } } },
    });
  }

  /// The same models the C++ twin runs, with the code its gate answers with.
  const cases: Array<{ name: string; expected: ErrorCode; options: () => GenerateOptions }> = [
    {
      name: 'weights on a generated boundary value',
      expected: ErrorCode.Ok,
      options: boundaryWeightModel,
    },
    {
      name: 'weights on a value nothing produces',
      expected: ErrorCode.InvalidInput,
      options: () => {
        const opts = boundaryWeightModel();
        opts.weights.entries.age['not a value'] = 2;
        return opts;
      },
    },
    {
      name: 'integer boundary with a step other than one',
      expected: ErrorCode.InvalidInput,
      options: () => {
        const opts = boundaryWeightModel();
        opts.boundaryConfigs.age.step = 5;
        return opts;
      },
    },
    {
      name: 'boundary parameter declaring only an invalid value',
      expected: ErrorCode.Ok,
      options: () =>
        createGenerateOptions({
          parameters: [
            { name: 'age', values: ['999'], invalid: [true] },
            { name: 'plan', values: ['free', 'pro'] },
          ],
          boundaryConfigs: {
            age: { type: BoundaryType.Integer, minValue: 0, maxValue: 10, step: 1 },
          },
        }),
    },
    {
      // '5' is unambiguous before expansion and collides with a generated value
      // after it, so the collection is judged on the expanded value space.
      name: 'alias that only expansion makes ambiguous',
      expected: ErrorCode.InvalidInput,
      options: () =>
        createGenerateOptions({
          parameters: [
            { name: 'n', values: ['10'], aliases: [['5']] },
            { name: 'os', values: ['win', 'mac'] },
          ],
          boundaryConfigs: { n: { type: BoundaryType.Integer, minValue: 4, maxValue: 6, step: 1 } },
        }),
    },
    {
      name: 'string data beyond the aggregate budget',
      expected: ErrorCode.InvalidInput,
      options: () =>
        createGenerateOptions({
          parameters: [
            {
              name: 'wide',
              values: Array.from({ length: 20 }, (_, i) => `${'x'.repeat(60 * 1024)}${i}`),
            },
            { name: 'plan', values: ['free', 'pro'] },
          ],
        }),
    },
    {
      // Expanding first would rebuild a metadata array of matching length and
      // mask the disagreement, so expansion rejects it before any later rule
      // sees the parameter.
      name: 'boundary parameter with mismatched metadata',
      expected: ErrorCode.InvalidInput,
      options: () =>
        createGenerateOptions({
          parameters: [
            { name: 'n', values: ['5'], invalid: [true, false] },
            { name: 'plan', values: ['free', 'pro'] },
          ],
          boundaryConfigs: { n: { type: BoundaryType.Integer, minValue: 4, maxValue: 6, step: 1 } },
        }),
    },
    {
      name: 'strength below one',
      expected: ErrorCode.InvalidInput,
      options: () => {
        const opts = boundaryWeightModel();
        opts.strength = 0;
        return opts;
      },
    },
    {
      name: 'sub-model naming an unknown parameter',
      expected: ErrorCode.InvalidInput,
      options: () => {
        const opts = boundaryWeightModel();
        opts.subModels.push({ parameterNames: ['nonexistent'], strength: 1 });
        return opts;
      },
    },
    {
      // The range would supply the values, but per-value metadata has nothing
      // to attach to until it does.
      name: 'boundary parameter carrying metadata but no declared values',
      expected: ErrorCode.InvalidInput,
      options: () =>
        createGenerateOptions({
          parameters: [
            { name: 'n', values: [], invalid: [true] },
            { name: 'plan', values: ['free', 'pro'] },
          ],
          boundaryConfigs: {
            n: { type: BoundaryType.Integer, minValue: 0, maxValue: 10, step: 1 },
          },
        }),
    },
    {
      // Within the maximum as declared, past it once expansion has run.
      name: 'expansion pushing the value count past the per-parameter maximum',
      expected: ErrorCode.InvalidInput,
      options: () =>
        createGenerateOptions({
          parameters: [
            { name: 'n', values: Array.from({ length: 16381 }, (_, i) => String(i + 1)) },
            { name: 'plan', values: ['free', 'pro'] },
          ],
          boundaryConfigs: {
            n: { type: BoundaryType.Integer, minValue: 100000, maxValue: 100001, step: 1 },
          },
        }),
    },
    {
      // A row's members reach the engine as indices, but a member that did not
      // resolve keeps the caller's own text, and that text is charged.
      name: 'recorded-row text beyond the aggregate budget',
      expected: ErrorCode.InvalidInput,
      options: () =>
        createGenerateOptions({
          parameters: [
            { name: 'a', values: ['0', '1'] },
            { name: 'b', values: ['0', '1'] },
          ],
          seeds: Array.from({ length: 40 }, () => ({
            values: [UNASSIGNED, UNASSIGNED],
            unresolved: ['x'.repeat(60 * 1024), 'y'.repeat(60 * 1024)],
          })),
        }),
    },
  ];

  /// Every entry point's answer for one model, in a fixed order.
  ///
  /// All three reach the engine through one acceptance path, so what they say
  /// about a model is one fact asked three ways. Collected before any of them is
  /// judged, so a failure reports what every entry point answered rather than
  /// stopping at the first one that differs.
  function entryPointCodes(options: () => GenerateOptions): Record<string, ErrorCode> {
    return {
      generate: generate(options()).error.code,
      estimateModel: estimateModel(options()).error.code,
      extend: extend([], options()).error.code,
    };
  }

  // Two assertions, because two different things can go wrong and the table is
  // useless for deciding which if it cannot tell them apart.
  //
  // The derived one compares each entry point against an independent second
  // call to the gate. Nothing here says what that call should return, so a rule
  // that legitimately moves does not make it red; an entry point that stops
  // routing through the gate does, and so does a second description of the
  // composition drifting from the model's own.
  //
  // The stated one anchors the gate itself to the code each case is an example
  // of. Without it a rule can move in the gate and in every entry point at once
  // and the comparison above stays green — including a move that stops charging
  // something, which is the fail-open direction. That is not hypothetical here:
  // this table went green through a change that left one path accepting
  // unbounded row text, and the row it caught it on is still here.
  it('answers every entry point with the same code the model gate answers with', () => {
    for (const testCase of cases) {
      const gate = acceptOptions(testCase.options()).error.code;
      expect(gate, testCase.name).toBe(testCase.expected);
      const codes = entryPointCodes(testCase.options);
      for (const [entryPoint, code] of Object.entries(codes)) {
        expect(code, `${testCase.name}: ${entryPoint}: ${JSON.stringify(codes)}`).toBe(gate);
      }
    }
  });
});
