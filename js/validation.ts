/**
 * Shared input-validation helpers for the coverwise public surfaces.
 *
 * Both the WASM-backed (`js/index.ts`) and pure-TypeScript (`js/pure/index.ts`)
 * entry points run identical structural checks before delegating to their
 * respective engines. This module is the single source of truth for that logic
 * so the two surfaces cannot drift apart.
 *
 * Every public surface throws {@link CoverwiseError}. The injected factory is
 * retained for direct helper tests and embedders, while the package entrypoints
 * both provide the canonical CoverwiseError factory.
 */

import { boundaryShapeError } from '../src/ts/model/boundary-rules.js';
import {
  aggregateBudgetExceeded,
  chargedStringContext,
  stringBudgetExceeded,
} from '../src/ts/model/budget.js';
import type { ChargedText } from '../src/ts/model/generate-options.js';
import {
  constraintCountExceeded,
  parameterCountExceeded,
  rowCountExceeded,
  valueCountExceeded,
} from '../src/ts/model/limit-messages.js';
import {
  MAX_AGGREGATE_STRING_BYTES,
  MAX_CONSTRAINTS,
  MAX_PARAMETERS,
  MAX_STRING_BYTES,
  MAX_TESTS,
  MAX_VALUES_PER_PARAMETER,
} from '../src/ts/model/limits.js';
import { utf8ByteLength } from '../src/ts/model/utf8.js';
import { asciiToUpper } from '../src/ts/util/string_util.js';
import type { GenerateInput } from './types.js';
import { CoverwiseError } from './types.js';

/** The largest value the engine's unsigned 32-bit scalar fields hold. */
const MAX_UINT32 = 0xffffffff;

/**
 * Factory for the error thrown by the numeric scalar validators.
 *
 * Both package entry points inject the same thing: a factory building a
 * {@link CoverwiseError} with code `INVALID_INPUT`. The parameter is not a
 * difference between the surfaces — it is what lets these helpers be exercised
 * on their own, and lets an embedder reuse them with an error type of its own.
 */
export type ScalarErrorFactory = (message: string) => Error;

/**
 * Validate the optional `strength` field.
 *
 * @param strength - Candidate strength; `undefined`/`null` default to 2.
 * @param makeError - Error factory for the invalid case.
 * @returns The validated strength.
 */
export function validateStrength(strength: unknown, makeError: ScalarErrorFactory): number {
  if (strength === undefined || strength === null) {
    return 2;
  }
  if (
    typeof strength !== 'number' ||
    !Number.isInteger(strength) ||
    strength <= 0 ||
    strength > MAX_UINT32
  ) {
    throw makeError(
      `Invalid strength: ${String(strength)}. Must be an integer in [1, 4294967295].`,
    );
  }
  return strength;
}

/**
 * Validate the optional `maxTests` field.
 *
 * @param maxTests - Candidate value; `undefined`/`null` are accepted.
 * @param makeError - Error factory for the invalid case.
 */
export function validateMaxTests(maxTests: unknown, makeError: ScalarErrorFactory): void {
  if (maxTests === undefined || maxTests === null) {
    return;
  }
  if (
    typeof maxTests !== 'number' ||
    !Number.isInteger(maxTests) ||
    maxTests < 0 ||
    maxTests > MAX_UINT32
  ) {
    throw makeError(
      `Invalid maxTests: ${String(maxTests)}. Must be an integer in [0, 4294967295].`,
    );
  }
}

/**
 * Validate the optional `seed` field.
 *
 * @param seed - Candidate seed; `undefined`/`null` are accepted.
 * @param makeError - Error factory for the invalid case.
 */
export function validateSeed(seed: unknown, makeError: ScalarErrorFactory): void {
  if (seed === undefined || seed === null) {
    return;
  }
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > MAX_UINT32) {
    throw makeError(`Invalid seed: ${String(seed)}. Must be an integer in [0, 4294967295].`);
  }
}

function invalid(message: string): never {
  throw new CoverwiseError('INVALID_INPUT', message);
}

// --- Entry boundary ---

/** Whether a thrown value is one this package raised, without trusting it. */
function isCoverwiseError(thrown: unknown): thrown is CoverwiseError {
  try {
    return thrown instanceof CoverwiseError;
  } catch {
    // A value that refuses the prototype walk is not one this package raised.
    return false;
  }
}

/**
 * Name a thrown value.
 *
 * Inspecting it is caller code as much as the read that threw it — the prototype
 * walk behind `instanceof` can hit a proxy trap, `message` may be a getter, and
 * `String` may reach a `toString` that throws — so each step is attempted
 * defensively. A step that fails leaves the value unnamed rather than replacing
 * one foreign throw with another.
 */
function describeThrown(thrown: unknown): string {
  try {
    return thrown instanceof Error && thrown.message !== '' ? thrown.message : String(thrown);
  } catch {
    return 'a value that cannot be described';
  }
}

/**
 * Run a step that reads caller-supplied data and let nothing but a
 * {@link CoverwiseError} out of it.
 *
 * Reading a field of a caller's object runs caller code: a getter on a class
 * instance, a reactive ref, a store proxy's trap. Whatever that code throws is a
 * JavaScript exception this package did not raise, and it is reported as the
 * invalid input it is. The property-read wording belongs to this function alone:
 * a throw from anywhere else is not a caller's read.
 */
export function readingInput<T>(read: () => T): T {
  try {
    return read();
  } catch (thrown) {
    if (isCoverwiseError(thrown)) {
      throw thrown;
    }
    throw new CoverwiseError(
      'INVALID_INPUT',
      `Invalid input: a property read on the input threw (${describeThrown(thrown)}).`,
    );
  }
}

/**
 * The one error frame every public entry point runs inside.
 *
 * A {@link CoverwiseError} passes through; anything else that reaches here was
 * thrown by the engine itself, since a step that reads caller data runs under
 * {@link readingInput}, and is reported as an engine failure rather than as the
 * caller's input. Every entry point of every npm surface is written as a body
 * handed to this function, so one added later inherits the conversion.
 *
 * @param body - The entry point's work.
 * @param onEngineFailure - Told of a foreign throw before it is converted, so a
 *   surface that holds an engine can discard one that may be left in an
 *   unusable state.
 */
export function entryFrame<T>(body: () => T, onEngineFailure?: (thrown: unknown) => void): T {
  try {
    return body();
  } catch (thrown) {
    if (isCoverwiseError(thrown)) {
      throw thrown;
    }
    onEngineFailure?.(thrown);
    throw new CoverwiseError('INVALID_INPUT', `coverwise engine failed: ${describeThrown(thrown)}`);
  }
}

// --- Caller-data reader ---
//
// Every read of a caller's record goes through these, so the rules for holes,
// enumerability and absent cells are stated once and the WASM and pure surfaces
// cannot read different data from one object. They follow the compiled
// binding: a named field is an own key (enumerable or not), a row's cells are
// its own enumerable string keys, and an array element is read by index, so a
// hole is `undefined` and fails the same type check any other absent element
// does.

/** Whether `record` carries `field` as an own key, enumerable or not. */
export function hasOwnField(record: object, field: string): boolean {
  return Object.hasOwn(record, field);
}

/** The cells of a row or weights map: its own enumerable string keys, with values. */
export function ownEntries(record: object): Array<[string, unknown]> {
  return Object.entries(record);
}

/** The own enumerable string keys of a record. */
export function ownKeys(record: object): string[] {
  return Object.keys(record);
}

/** Whether `name` is one of the row's cells, and so visible to the binding. */
export function hasCell(row: object, name: string): boolean {
  return Object.prototype.propertyIsEnumerable.call(row, name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isParameterScalar(value: unknown): value is string | number | boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

// The budgets are stated in UTF-8 bytes and the model layer measures them with
// utf8ByteLength, so this module measures with the same function: two
// measurements of one documented limit are two limits.
const utf8Bytes = utf8ByteLength;

/** Whether a string holds a UTF-16 surrogate with no partner. */
function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; ++i) {
    const code = value.charCodeAt(i);
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(i + 1);
      if (!(low >= 0xdc00 && low <= 0xdfff)) {
        return true;
      }
      ++i;
    }
  }
  return false;
}

/**
 * A running total of the caller strings accepted so far in one call.
 *
 * The documented aggregate budget is a limit on the call, not on any one
 * argument, so every entry point that reads more than one caller-supplied
 * structure threads a single one of these through all of them.
 */
export interface StringBudget {
  /** Everything charged so far: the model's strings and the rows'. */
  value: number;
  /** The part of `value` that came from rows, which the model layer never sees. */
  rows: number;
}

/** Start a fresh aggregate budget for one public call. */
export function createStringBudget(): StringBudget {
  return { value: 0, rows: 0 };
}

/**
 * The row text a call has charged, in the form the acceptance gate takes.
 *
 * The gate then charges the model's own strings on top of it, so a pure-TS call
 * reaches the verdict the compiled module and the command line reach for the
 * same input.
 */
export function chargedRowText(budget: StringBudget): ChargedText {
  return { bytes: budget.rows, rowsCounted: true };
}

/**
 * Charge a string, already measured, against the aggregate budget.
 *
 * The refusal is quoted rather than written: the budget is one documented
 * limit, and this reader and the model layer are two places that can be the one
 * to cross it.
 */
function chargeAggregate(bytes: number, aggregate: StringBudget): void {
  aggregate.value += bytes;
  if (aggregate.value > MAX_AGGREGATE_STRING_BYTES) {
    invalid(aggregateBudgetExceeded());
  }
}

/**
 * Charge one caller string, refusing it if it is not valid text or is over the
 * per-string limit.
 *
 * The context and both budget refusals are quoted from the shared budget
 * module: the limits are documented per input, so what a surface may do about
 * one is measure it and report what that module says, never word it again. A
 * string with an unpaired surrogate has no UTF-8 form, so it could not reach the
 * engine as written and is refused on every field alike.
 *
 * @returns The string's UTF-8 length.
 */
function validateStringBudget(value: string, context: string, aggregate?: StringBudget): number {
  if (hasLoneSurrogate(value)) {
    invalid(`${context} contains an unpaired surrogate, which is not valid UTF-8`);
  }
  const bytes = utf8Bytes(value);
  if (bytes > MAX_STRING_BYTES) {
    invalid(stringBudgetExceeded(context));
  }
  if (aggregate) {
    chargeAggregate(bytes, aggregate);
  }
  return bytes;
}

/**
 * Check the shape of a parameter's boundary fields.
 *
 * Only the shape: whether `type`, `range` and `step` are the kinds of JS value
 * the engine can convert. Whether the range is ordered, whether the endpoints
 * are safe integers, whether the step is one an integer expansion can honor —
 * those are acceptance rules, and they live once in the model layer so the CLI,
 * the WASM binding and this module cannot disagree about them. The refusals are
 * quoted from the shared rule module for the same reason.
 */
function validateBoundary(parameter: Record<string, unknown>, name: string): void {
  const hasBoundary =
    hasOwnField(parameter, 'type') ||
    hasOwnField(parameter, 'range') ||
    hasOwnField(parameter, 'step');
  if (!hasBoundary) {
    return;
  }

  if (parameter.type !== 'integer' && parameter.type !== 'float') {
    invalid(boundaryShapeError.type(name));
  }
  const range = parameter.range;
  if (
    !Array.isArray(range) ||
    range.length !== 2 ||
    typeof range[0] !== 'number' ||
    typeof range[1] !== 'number'
  ) {
    invalid(boundaryShapeError.range(name));
  }
  if (parameter.step !== undefined && typeof parameter.step !== 'number') {
    invalid(boundaryShapeError.step(name));
  }
}

/**
 * Validate the complete runtime shape of a parameter array.
 *
 * @param parameters - The candidate parameter array.
 * @param aggregate - Budget to charge the model's strings against. An entry
 *   point that also reads rows passes the one it charges those against, so the
 *   documented limit applies to the call rather than to each argument. Omitted
 *   by a caller checking shape alone; the per-string checks do not depend on it.
 */
export function validateParameters(parameters: unknown, aggregate?: StringBudget): void {
  if (!Array.isArray(parameters)) {
    invalid('Invalid parameters: must be an array.');
  }
  if (parameters.length > MAX_PARAMETERS) {
    invalid(parameterCountExceeded(parameters.length));
  }
  const exactNames = new Set<string>();
  const foldedNames = new Set<string>();
  for (let pi = 0; pi < parameters.length; ++pi) {
    const parameter = parameters[pi];
    if (!isRecord(parameter)) {
      invalid(`Invalid parameter at index ${pi}: must be an object.`);
    }
    if (typeof parameter.name !== 'string' || parameter.name.length === 0) {
      invalid('Parameter name must be a non-empty string');
    }
    validateStringBudget(
      parameter.name,
      chargedStringContext.parameterName(parameter.name),
      aggregate,
    );
    if (exactNames.has(parameter.name)) {
      invalid(`Duplicate parameter name '${parameter.name}'`);
    }
    exactNames.add(parameter.name);
    // The same fold the engines apply, so this module and they agree on which
    // two names are the same name.
    const foldedName = asciiToUpper(parameter.name);
    if (foldedNames.has(foldedName)) {
      invalid(`Parameter names must not differ only by ASCII case: '${parameter.name}'`);
    }
    foldedNames.add(foldedName);
    if (!Array.isArray(parameter.values)) {
      invalid(`Parameter '${parameter.name}' must have at least one value`);
    }
    if (parameter.values.length > MAX_VALUES_PER_PARAMETER) {
      invalid(valueCountExceeded(parameter.name));
    }
    validateBoundary(parameter, parameter.name);
    if (parameter.values.length === 0 && parameter.type === undefined) {
      invalid(`Parameter '${parameter.name}' must have at least one value`);
    }
    for (let vi = 0; vi < parameter.values.length; ++vi) {
      const value = parameter.values[vi];
      // A number or boolean is charged as the text the engine renders for it.
      if (isParameterScalar(value)) {
        validateStringBudget(
          String(value),
          chargedStringContext.parameterValue(parameter.name, vi),
          aggregate,
        );
        continue;
      }
      // Establish the object shape before reading `.value`; `null`, `undefined`
      // and sparse holes must surface as a structured error, not a TypeError.
      if (!isRecord(value) || !hasOwnField(value, 'value') || !isParameterScalar(value.value)) {
        invalid(`Invalid value at ${parameter.name}[${vi}]: expected string, number, or boolean.`);
      }
      validateStringBudget(
        String(value.value),
        chargedStringContext.parameterValue(parameter.name, vi),
        aggregate,
      );
      if (value.invalid !== undefined && typeof value.invalid !== 'boolean') {
        invalid(`Invalid flag at ${parameter.name}[${vi}] must be boolean.`);
      }
      if (value.aliases !== undefined) {
        const aliases = value.aliases;
        // An index loop reads a sparse hole as the `undefined` it fails on.
        if (!Array.isArray(aliases)) {
          invalid(`Aliases at ${parameter.name}[${vi}] must be non-empty strings.`);
        }
        for (let ai = 0; ai < aliases.length; ++ai) {
          if (typeof aliases[ai] !== 'string' || aliases[ai].length === 0) {
            invalid(`Aliases at ${parameter.name}[${vi}] must be non-empty strings.`);
          }
        }
        for (let ai = 0; ai < aliases.length; ++ai) {
          validateStringBudget(
            aliases[ai],
            chargedStringContext.valueAlias(parameter.name, vi),
            aggregate,
          );
        }
      }
      if (value.class !== undefined && typeof value.class !== 'string') {
        invalid(`Class at ${parameter.name}[${vi}] must be a string.`);
      }
      if (typeof value.class === 'string') {
        validateStringBudget(
          value.class,
          chargedStringContext.equivalenceClass(parameter.name, vi),
          aggregate,
        );
      }
    }
  }
}

/**
 * Collect the declared parameter names for {@link validateTestArray}.
 *
 * @returns The names, or `undefined` when `parameters` is not shaped well
 *   enough to read them from — the caller's own check of it reports that.
 */
export function declaredParameterNames(parameters: unknown): ReadonlySet<string> | undefined {
  if (!Array.isArray(parameters)) {
    return undefined;
  }
  const names = new Set<string>();
  for (const parameter of parameters) {
    if (!isRecord(parameter) || typeof parameter.name !== 'string') {
      return undefined;
    }
    names.add(parameter.name);
  }
  return names;
}

/**
 * Validate that a test-case array contains object rows with scalar values.
 *
 * A suite is the largest thing a caller submits, so a row's values are charged
 * against the aggregate budget like every other input string. Its keys are not:
 * a key is a parameter name, already charged once as a model string, and
 * charging it again per row would count the same text as many times as the
 * suite is long — which caps the row count at the budget divided by the model
 * width rather than at the documented row ceiling.
 *
 * @param tests - The candidate row array.
 * @param field - The caller's own name for this array, quoted in a rejection.
 * @param aggregate - Budget shared with the other arguments of the same call.
 *   Omitted by a caller checking shape alone: a second budget is a second
 *   allowance, and one call has one.
 * @param parameterNames - The declared parameter names. Only a cell under one of
 *   them must be a scalar; a cell under any other key is skipped, as the engines
 *   skip it. Omitted, every key is treated as declared.
 */
export function validateTestArray(
  tests: unknown,
  field: string,
  aggregate?: StringBudget,
  parameterNames?: ReadonlySet<string>,
): void {
  if (!Array.isArray(tests)) {
    invalid(`Invalid ${field}: must be an array.`);
  }
  if (tests.length > MAX_TESTS) {
    invalid(rowCountExceeded(field, tests.length));
  }
  for (let i = 0; i < tests.length; ++i) {
    const test = tests[i];
    if (!isRecord(test)) {
      invalid(`Invalid ${field}[${i}]: must be an object.`);
    }
    for (const [name, value] of ownEntries(test)) {
      if (!isParameterScalar(value) && (!parameterNames || parameterNames.has(name))) {
        invalid(`Invalid ${field}[${i}].${name}: expected string, number, or boolean.`);
      }
      // A key naming no parameter is skipped by the engine but still caller
      // text, so it has to be well-formed like anything else.
      if (hasLoneSurrogate(name)) {
        invalid(
          `Invalid ${field}[${i}]: a key contains an unpaired surrogate, which is not valid UTF-8`,
        );
      }
      // Only text the caller wrote is charged: a number or boolean is rendered by
      // the engine, and the model layer charges what it renders for a parameter.
      if (typeof value === 'string') {
        const bytes = validateStringBudget(
          value,
          chargedStringContext.rowValue(field, i),
          aggregate,
        );
        if (aggregate) {
          aggregate.rows += bytes;
        }
      }
    }
  }
}

/**
 * Validate an optional constraint expression array.
 *
 * @param constraints - The candidate expression array.
 * @param aggregate - Budget for the call these expressions belong to. Omitted
 *   where they have already been charged; the per-string check does not depend
 *   on it.
 */
export function validateConstraints(constraints: unknown, aggregate?: StringBudget): void {
  if (constraints === undefined || constraints === null) {
    return;
  }
  if (!Array.isArray(constraints)) {
    invalid('Invalid constraints: must be an array of strings.');
  }
  // An index loop reads a sparse hole as the `undefined` it fails on.
  for (let i = 0; i < constraints.length; ++i) {
    if (typeof constraints[i] !== 'string') {
      invalid('Invalid constraints: must be an array of strings.');
    }
  }
  if (constraints.length > MAX_CONSTRAINTS) {
    invalid(constraintCountExceeded(constraints.length));
  }
  for (let i = 0; i < constraints.length; ++i) {
    validateStringBudget(constraints[i], chargedStringContext.constraintExpression(), aggregate);
  }
}

function validateSeedRows(input: Record<string, unknown>, aggregate: StringBudget): void {
  if (input.seeds === undefined || input.seeds === null) {
    return;
  }
  validateTestArray(input.seeds, 'seeds', aggregate);
  const seeds = input.seeds as Array<Record<string, unknown>>;
  const parameters = input.parameters as Array<Record<string, unknown>>;
  const names = new Set(parameters.map((parameter) => parameter.name as string));
  for (let i = 0; i < seeds.length; ++i) {
    const seed = seeds[i];
    for (const name of names) {
      if (!hasCell(seed, name)) {
        invalid(`Invalid seeds[${i}]: missing parameter '${name}'.`);
      }
    }
    for (const name of ownKeys(seed)) {
      if (!names.has(name)) {
        invalid(`Invalid seeds[${i}]: unknown parameter '${name}'.`);
      }
    }
  }
}

/**
 * Validate the optional `subModels` array.
 *
 * A sub-model's parameter names are caller strings the engine holds, so they
 * are charged here — the layer nearest the caller — rather than being left to
 * the model layer, where the same limit would be reported about a value the
 * caller cannot see they wrote.
 *
 * @param subModels - The candidate sub-model array.
 * @param aggregate - Budget for the call the sub-models belong to.
 */
function validateSubModels(subModels: unknown, aggregate: StringBudget): void {
  if (subModels === undefined || subModels === null) {
    return;
  }
  if (!Array.isArray(subModels)) {
    invalid('Invalid subModels: must be an array.');
  }
  for (let i = 0; i < subModels.length; ++i) {
    const subModel = subModels[i];
    if (
      !isRecord(subModel) ||
      !Array.isArray(subModel.parameters) ||
      subModel.parameters.length === 0 ||
      typeof subModel.strength !== 'number' ||
      !Number.isInteger(subModel.strength) ||
      subModel.strength < 1 ||
      subModel.strength > MAX_UINT32
    ) {
      invalid(`Invalid subModels[${i}].`);
    }
    const names: unknown[] = subModel.parameters;
    // An index loop reads a sparse hole as the `undefined` it fails on.
    for (let ni = 0; ni < names.length; ++ni) {
      if (typeof names[ni] !== 'string') {
        invalid(`Invalid subModels[${i}].`);
      }
    }
    for (let ni = 0; ni < names.length; ++ni) {
      validateStringBudget(
        names[ni] as string,
        chargedStringContext.subModelParameterName(),
        aggregate,
      );
    }
  }
}

/**
 * Validate the optional `weights` object.
 *
 * A weight is keyed by a parameter name and a value name, and those keys are
 * the caller's own strings — the only place in the input where text arrives as
 * a key rather than as a value. The walk that charges the rest of the input
 * reads values, so it never sees them, and the model layer charges them: they
 * are charged here so the same model costs the same on every surface.
 *
 * @param weights - The candidate weights object.
 * @param aggregate - Budget for the call the weights belong to.
 */
function validateWeights(weights: unknown, aggregate: StringBudget): void {
  if (weights === undefined || weights === null) {
    return;
  }
  if (!isRecord(weights)) {
    invalid('Invalid weights: must be an object.');
  }
  for (const [parameter, valueWeights] of ownEntries(weights)) {
    validateStringBudget(parameter, chargedStringContext.weightParameterName(), aggregate);
    if (!isRecord(valueWeights)) {
      invalid(`Invalid weights.${parameter}: must be an object.`);
    }
    for (const [value, weight] of ownEntries(valueWeights)) {
      validateStringBudget(value, chargedStringContext.weightValueName(), aggregate);
      if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) {
        invalid(`Invalid weight for ${parameter}=${value}: must be finite and positive.`);
      }
    }
  }
}

/**
 * Run the full structural validation for a {@link GenerateInput}.
 *
 * Each field validator below charges the strings it reads, so what the budget
 * sees is exactly the documented charged set: a field the schema does not read
 * is reached by no validator and therefore costs nothing. A walk that charged
 * every string it could find instead would bill a caller for a `description` or
 * a `$schema` the engine never holds, and refuse on this surface a model the
 * command line accepts.
 *
 * @param input - The generate/extend input to validate.
 * @param makeError - Error factory for the numeric scalar checks.
 * @param aggregate - Budget shared with arguments that are not part of `input`,
 *   such as the rows handed to extend. One call has one, so every field below
 *   draws from it.
 */
export function validateGenerateInput(
  input: GenerateInput,
  makeError: ScalarErrorFactory,
  aggregate: StringBudget = createStringBudget(),
): void {
  if (!isRecord(input)) {
    invalid('Invalid input: must be an object.');
  }
  validateParameters(input.parameters, aggregate);
  validateStrength(input.strength, makeError);
  validateMaxTests(input.maxTests, makeError);
  validateSeed(input.seed, makeError);
  validateConstraints(input.constraints, aggregate);
  validateSeedRows(input, aggregate);
  validateSubModels(input.subModels, aggregate);
  validateWeights(input.weights, aggregate);
}

/** The extend modes currently supported by the engine. */
const SUPPORTED_EXTEND_MODES = ['strict'] as const;

/**
 * Validate the optional `mode` field of an extend input. `'strict'` (keep
 * existing tests as-is) is the only supported mode today; any other value is
 * rejected rather than silently ignored. Throws {@link CoverwiseError} otherwise.
 */
export function validateExtendMode(mode: unknown): void {
  if (mode === undefined || mode === null) {
    return;
  }
  if (typeof mode !== 'string' || !(SUPPORTED_EXTEND_MODES as readonly string[]).includes(mode)) {
    throw new CoverwiseError(
      'INVALID_INPUT',
      `Invalid extend mode: ${String(mode)}. Supported modes: ${SUPPORTED_EXTEND_MODES.join(', ')}.`,
    );
  }
}
