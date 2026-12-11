/// The refusals for an input over a documented count limit, worded once.

import { MAX_CONSTRAINTS, MAX_PARAMETERS, MAX_TESTS, MAX_VALUES_PER_PARAMETER } from './limits.js';

// Every surface that checks a count limit reports it with these, so one
// over-limit input reads the same whichever reader met it first. The C++ half
// is src/model/limit_messages.h; `limit-messages.test.ts` reads it and checks
// that both spell each sentence alike.

/** The refusal for a model declaring more than {@link MAX_PARAMETERS} parameters. */
export function parameterCountExceeded(count: number): string {
  return `Parameter count ${count} exceeds maximum of ${MAX_PARAMETERS}`;
}

/** The refusal for a parameter declaring more than {@link MAX_VALUES_PER_PARAMETER} values. */
export function valueCountExceeded(parameter: string): string {
  return `Parameter '${parameter}' has too many values (maximum ${MAX_VALUES_PER_PARAMETER})`;
}

/** The refusal for a model with more than {@link MAX_CONSTRAINTS} constraint expressions. */
export function constraintCountExceeded(count: number): string {
  return `Constraint count ${count} exceeds maximum of ${MAX_CONSTRAINTS}`;
}

/** The refusal for a `tests` array of more than {@link MAX_TESTS} rows. */
export function testCountExceeded(count: number): string {
  return `Test count ${count} exceeds maximum of ${MAX_TESTS}`;
}

/** The refusal for a `seeds` array of more than {@link MAX_TESTS} rows. */
export function seedCountExceeded(count: number): string {
  return `Seed test count ${count} exceeds maximum of ${MAX_TESTS}`;
}

/** The refusal for an `existing` array of more than {@link MAX_TESTS} rows. */
export function existingCountExceeded(count: number): string {
  return `Existing test count ${count} exceeds maximum of ${MAX_TESTS}`;
}

/**
 * The refusal for `existing` and `seeds` that together exceed {@link MAX_TESTS}
 * rows, which they share because they become one suite.
 */
export function existingAndSeedCountExceeded(count: number): string {
  return `Existing and seed test count ${count} exceeds maximum of ${MAX_TESTS}`;
}

/**
 * The refusal for a row array over {@link MAX_TESTS} rows, chosen by the
 * caller's key for it.
 *
 * @param field - `tests`, `seeds` or `existing`.
 * @param count - The number of rows the caller sent.
 */
export function rowCountExceeded(field: string, count: number): string {
  if (field === 'seeds') {
    return seedCountExceeded(count);
  }
  if (field === 'existing') {
    return existingCountExceeded(count);
  }
  return testCountExceeded(count);
}
