/// @file coverage_validator.cpp

#include "validator/coverage_validator.h"

#include <algorithm>
#include <set>
#include <string>
#include <tuple>
#include <unordered_map>
#include <vector>

#include "model/surface_error.h"
#include "model/tuning_limits.h"
#include "util/combinatorics.h"

namespace coverwise {
namespace validator {

namespace {

using model::kMaxClassTupleSearchNodes;
using model::kMaxCombinations;
using model::kMaxDiagnosticTuples;
using model::kMaxSearchNodes;
using model::kMaxTuples;

struct SearchBudget {
  uint64_t remaining = kMaxSearchNodes;
  bool exceeded = false;
};

/// @brief One level of the feasibility search: the parameter assigned there and
///        the value currently being tried.
struct SearchFrame {
  uint32_t param;
  uint32_t value;
};

/// @brief Backtracking stack owned by the caller so a search allocates nothing.
///
/// Depth is bounded by the parameter count, so a caller that reserves that many
/// frames once can run any number of searches without touching the heap.
using SearchStack = std::vector<SearchFrame>;

model::Error ValidateTestCount(size_t test_count) {
  if (test_count <= model::kMaxTests) return {};
  return {model::Error::Code::kInvalidInput,
          "Test count " + std::to_string(test_count) + " exceeds maximum of " +
              std::to_string(model::kMaxTests),
          ""};
}

/// @brief Smallest valid value index at or after @p start, or the domain size.
uint32_t NextValidValue(const model::Parameter& parameter, uint32_t start) {
  for (uint32_t vi = start; vi < parameter.size(); ++vi) {
    if (!parameter.is_invalid(vi)) return vi;
  }
  return static_cast<uint32_t>(parameter.size());
}

// Independent feasibility oracle. This intentionally does not use the core
// solver so validator agreement cannot be caused by shared implementation.
//
// The search runs on an explicit stack: its depth grows with the parameter
// count, and a satisfiable chain spends only one node of the budget per level,
// so the node budget alone does not bound how deep it goes. Stack use therefore
// stays independent of the model size, while the enumeration order, budget
// accounting and assignment side effects match a recursive descent.
//
// @p assignment is left exactly as it was received on every exit path, so a
// caller can hand over its own scratch buffer instead of copying the partial.
bool ValidatorSearch(const std::vector<model::Parameter>& params,
                     const std::vector<model::Constraint>& constraints,
                     std::vector<uint32_t>& assignment, uint32_t cursor, SearchBudget& budget,
                     SearchStack& stack) {
  stack.clear();
  bool expand = true;

  for (;;) {
    if (expand) {
      expand = false;
      bool dead = false;
      if (budget.remaining == 0) {
        budget.exceeded = true;
        dead = true;
      } else {
        --budget.remaining;
        for (const auto& constraint : constraints) {
          if (constraint->Evaluate(assignment) == model::ConstraintResult::kFalse) {
            dead = true;
            break;
          }
        }
      }
      if (!dead) {
        while (cursor < params.size() && assignment[cursor] != model::kUnassigned) {
          ++cursor;
        }
        if (cursor == params.size()) {
          bool satisfied = true;
          for (const auto& constraint : constraints) {
            if (constraint->Evaluate(assignment) != model::ConstraintResult::kTrue) {
              satisfied = false;
              break;
            }
          }
          if (satisfied) {
            // Undo this search's own writes so the caller's buffer comes back
            // holding exactly the partial assignment it passed in.
            for (const auto& frame : stack) assignment[frame.param] = model::kUnassigned;
            return true;
          }
        } else {
          uint32_t vi = NextValidValue(params[cursor], 0);
          if (vi < params[cursor].size()) {
            assignment[cursor] = vi;
            stack.push_back({cursor, vi});
            ++cursor;
            expand = true;
            continue;
          }
        }
      }
    }

    // Backtrack. An exhausted budget unwinds without trying further values, so
    // the caller sees an untouched assignment together with budget.exceeded.
    if (stack.empty()) return false;
    SearchFrame& top = stack.back();
    uint32_t vi = budget.exceeded ? static_cast<uint32_t>(params[top.param].size())
                                  : NextValidValue(params[top.param], top.value + 1);
    if (vi < params[top.param].size()) {
      top.value = vi;
      assignment[top.param] = vi;
      cursor = top.param + 1;
      expand = true;
      continue;
    }
    assignment[top.param] = model::kUnassigned;
    stack.pop_back();
  }
}

/// @brief Whether @p partial extends to a full valid, constraint-satisfying
///        assignment. @p partial is scratch: it is restored before returning.
///
/// @p budget is spent by this search and carries back whether it ran out, so a
/// caller deciding one question with several searches can hold them to one
/// shared total instead of handing each a fresh budget.
bool HasSatisfyingCompletion(const std::vector<model::Parameter>& params,
                             const std::vector<model::Constraint>& constraints,
                             std::vector<uint32_t>& partial, SearchStack& stack,
                             SearchBudget& budget) {
  return ValidatorSearch(params, constraints, partial, 0, budget, stack);
}

model::Error ValidateSatisfiableModel(const std::vector<model::Parameter>& params,
                                      const std::vector<model::Constraint>& constraints) {
  if (constraints.empty()) return {};
  std::vector<uint32_t> assignment(params.size(), model::kUnassigned);
  SearchStack stack;
  SearchBudget budget;
  if (HasSatisfyingCompletion(params, constraints, assignment, stack, budget)) return {};
  if (budget.exceeded) {
    return {model::Error::Code::kConstraintError, "Constraint search budget exceeded",
            "The constraint model is too complex to solve within the search budget"};
  }
  return {model::Error::Code::kConstraintError, "Constraints are unsatisfiable",
          "No complete assignment using valid values satisfies all constraints"};
}

std::string ValidatePositiveTest(const model::TestCase& test,
                                 const std::vector<model::Parameter>& params,
                                 const std::vector<model::Constraint>& constraints) {
  if (test.values.size() != params.size()) {
    return "expected " + std::to_string(params.size()) + " value(s), got " +
           std::to_string(test.values.size());
  }
  for (uint32_t pi = 0; pi < params.size(); ++pi) {
    uint32_t vi = test.values[pi];
    if (vi >= params[pi].size()) {
      // A row the caller recorded is described back to them in their own terms.
      // The index here is kUnassigned whenever the row drifted from the model,
      // and printing that sentinel tells the caller nothing about which part of
      // what they submitted no longer fits.
      if (pi < test.unresolved.size() && test.unresolved[pi].has_value()) {
        return "value '" + *test.unresolved[pi] + "' is not declared by parameter " +
               params[pi].name;
      }
      if (vi == model::kUnassigned) {
        return "missing value for parameter " + params[pi].name;
      }
      return "value index " + std::to_string(vi) + " is out of range for parameter " +
             params[pi].name;
    }
    if (params[pi].is_invalid(vi)) {
      return "value " + params[pi].name + "=" + params[pi].values[vi] + " is marked invalid";
    }
  }
  for (size_t ci = 0; ci < constraints.size(); ++ci) {
    if (constraints[ci]->Evaluate(test.values) != model::ConstraintResult::kTrue) {
      return "violates constraint #" + std::to_string(ci + 1) +
             " (constraint evaluation is false or indeterminate)";
    }
  }
  return {};
}

/// @brief Wording of the errors a preflight walk reports.
struct PreflightText {
  const char* combinations_message;
  const char* combinations_detail_suffix;
  const char* tuples_message;
  const char* tuples_detail_label;
};

/// @brief Bounds the tuple enumeration before it starts.
///
/// Walks every C(n, strength) combination of the n domains and rejects the model when
/// the combination count, or the tuple total summed over the combinations, exceeds its limit.
///
/// @param domain_sizes Per-parameter domain size, one entry per parameter (n = size()).
/// @param strength Combination size, 1 <= strength <= n.
/// @param text Wording of the errors returned.
model::Error PreflightWalk(const std::vector<uint32_t>& domain_sizes, uint32_t strength,
                           const PreflightText& text) {
  const uint32_t n = static_cast<uint32_t>(domain_sizes.size());
  uint64_t combinations = 0;
  if (!util::CheckedBinomial(n, strength, util::BinomialLimit(kMaxCombinations), combinations)) {
    return {model::Error::Code::kTupleExplosion, text.combinations_message,
            "Combinations exceed limit: " + std::to_string(kMaxCombinations) +
                text.combinations_detail_suffix};
  }

  std::vector<uint32_t> combo(strength);
  for (uint32_t i = 0; i < strength; ++i) combo[i] = i;
  uint64_t total = 0;
  for (;;) {
    uint64_t product = 1;
    for (uint32_t index : combo) {
      uint64_t radix = domain_sizes[index];
      if (radix != 0 && product > kMaxTuples / radix) {
        return {
            model::Error::Code::kTupleExplosion, text.tuples_message,
            std::string(text.tuples_detail_label) + " exceed limit: " + std::to_string(kMaxTuples)};
      }
      product *= radix;
    }
    if (total > kMaxTuples - product) {
      return {
          model::Error::Code::kTupleExplosion, text.tuples_message,
          std::string(text.tuples_detail_label) + " exceed limit: " + std::to_string(kMaxTuples)};
    }
    total += product;

    int pos = static_cast<int>(strength) - 1;
    while (pos >= 0 && combo[pos] == n - strength + static_cast<uint32_t>(pos)) --pos;
    if (pos < 0) break;
    ++combo[pos];
    for (uint32_t i = static_cast<uint32_t>(pos) + 1; i < strength; ++i) {
      combo[i] = combo[i - 1] + 1;
    }
  }
  return {};
}

model::Error PreflightEnumeration(const std::vector<model::Parameter>& params, uint32_t strength) {
  const uint32_t n = static_cast<uint32_t>(params.size());
  if (strength == 0 || strength > n) return {};
  std::vector<uint32_t> sizes;
  sizes.reserve(n);
  for (const auto& param : params) sizes.push_back(static_cast<uint32_t>(param.size()));
  return PreflightWalk(sizes, strength,
                       {"parameter combination metadata exceeds safety limit",
                        ". Reduce strength or parameter count.",
                        "t-wise tuple count exceeds safety limit", "Total tuples"});
}

}  // namespace

CoverageReport ValidateCoverage(const std::vector<model::Parameter>& params,
                                const std::vector<model::TestCase>& tests, uint32_t strength,
                                const std::vector<model::Constraint>& constraints) {
  CoverageReport report;
  uint32_t n = static_cast<uint32_t>(params.size());

  // A strength of 0, or greater than the parameter count, is invalid input —
  // the same rule generate enforces (options_validation.cpp). Reporting vacuous
  // 100% coverage here would make the oracle green-light an unanswerable query.
  if (strength == 0 || strength > n) {
    report.error = {model::Error::Code::kInvalidInput,
                    "Strength must be between 1 and parameter count",
                    "strength=" + std::to_string(strength) + ", parameters=" + std::to_string(n)};
    return report;
  }

  // ValidateParameters enforces the parameter budget (model::kMaxParameters),
  // and it runs before any feasibility search: the search walks one parameter
  // per level, so an oversized model has to be rejected up front rather than
  // discovered part-way through a descent.
  report.error = model::ValidateParameters(params);
  if (!report.error.ok()) return report;

  // The row bound every surface applies to a tests array, checked before any
  // row is looked at.
  report.error = ValidateTestCount(tests.size());
  if (!report.error.ok()) return report;

  report.error = ValidateSatisfiableModel(params, constraints);
  if (!report.error.ok()) return report;

  report.error = PreflightEnumeration(params, strength);
  if (!report.error.ok()) return report;

  // Step 1: Generate all C(n, strength) combinations of parameter indices.
  const auto combinations = util::GenerateCombinationsFlat(n, strength);

  // Reusable assignment buffer for constraint evaluation.
  std::vector<uint32_t> assignment(n, model::kUnassigned);
  std::vector<const model::TestCase*> valid_tests;
  valid_tests.reserve(tests.size());
  for (uint32_t i = 0; i < tests.size(); ++i) {
    auto reason = ValidatePositiveTest(tests[i], params, constraints);
    if (reason.empty()) {
      valid_tests.push_back(&tests[i]);
    } else {
      report.invalid_tests.push_back({i, std::move(reason)});
    }
  }

  // Buffers reused across combinations to avoid per-tuple heap allocation. The
  // search stack is reserved to the maximum depth a search can reach so even
  // the first feasibility check inside the tuple loop cannot grow it.
  std::vector<uint32_t> value_indices(strength);
  std::vector<char> covered_flags;
  SearchStack search_stack;
  search_stack.reserve(n);

  for (size_t combo_offset = 0; combo_offset < combinations.size(); combo_offset += strength) {
    const uint32_t* combo = combinations.data() + combo_offset;
    // Step 2: Enumerate all value tuples (cartesian product) for this combination.
    // Compute the number of tuples for this combination. Accumulate in 64-bit to
    // avoid silently wrapping (and under-counting) for large value counts.
    uint64_t num_tuples = 1;
    for (uint32_t j = 0; j < strength; ++j) {
      num_tuples *= params[combo[j]].size();
    }

    // Step 2.5: Project every valid test onto its flat value-tuple index for this
    // combination in a single pass, so the coverage check below is an O(1) lookup
    // instead of rescanning all tests per tuple. A valid test always has an
    // in-range value for every parameter (guaranteed by ValidatePositiveTest), so
    // the projection is total. The encoding here (most-significant digit first)
    // must match the decode in the tuple loop.
    covered_flags.assign(static_cast<size_t>(num_tuples), 0);
    for (const auto* test : valid_tests) {
      uint64_t flat = 0;
      for (uint32_t j = 0; j < strength; ++j) {
        flat = flat * params[combo[j]].size() + test->values[combo[j]];
      }
      covered_flags[static_cast<size_t>(flat)] = 1;
    }

    // Iterate over all value tuples using a flat index.
    for (uint64_t flat = 0; flat < num_tuples; ++flat) {
      // Decode flat index into value indices (mixed-radix decomposition).
      uint64_t remainder = flat;
      for (int i = static_cast<int>(strength) - 1; i >= 0; --i) {
        uint32_t radix = params[combo[i]].size();
        value_indices[i] = static_cast<uint32_t>(remainder % radix);
        remainder /= radix;
      }

      // Step 2a: Exclude tuples containing any invalid value from the coverage
      // universe entirely (matches the generator's
      // CoverageEngine::ExcludeInvalidValues semantics). Such tuples do not
      // count toward total_tuples or the uncovered list.
      bool contains_invalid_value = false;
      for (uint32_t j = 0; j < strength; ++j) {
        if (params[combo[j]].is_invalid(value_indices[j])) {
          contains_invalid_value = true;
          break;
        }
      }
      if (contains_invalid_value) {
        continue;
      }

      // Step 2b: If this tuple has no constraint-satisfying completion, exclude
      // it from the coverage universe entirely (matches the generator's
      // CoverageEngine::ExcludeInvalidTuples semantics).
      //
      // A covered tuple needs no search: the valid test that covers it is
      // itself a complete assignment of valid values satisfying every
      // constraint, so the completion witness is already in hand. Asking the
      // solver again can only reproduce that answer — or fail to reach it
      // within the node budget and report a feasible tuple as undecidable.
      const bool covered = covered_flags[static_cast<size_t>(flat)] != 0;
      if (!covered && !constraints.empty()) {
        for (uint32_t j = 0; j < strength; ++j) {
          assignment[combo[j]] = value_indices[j];
        }
        SearchBudget tuple_budget;
        bool excluded =
            !HasSatisfyingCompletion(params, constraints, assignment, search_stack, tuple_budget);
        // Reset assignment for reuse.
        for (uint32_t j = 0; j < strength; ++j) {
          assignment[combo[j]] = model::kUnassigned;
        }
        if (tuple_budget.exceeded) {
          report.omitted_uncovered = report.uncovered_count - report.uncovered.size();
          report.error = {model::Error::Code::kConstraintError, "Constraint search budget exceeded",
                          "Tuple feasibility could not be determined within the search budget"};
          return report;
        }
        if (excluded) {
          continue;
        }
      }

      ++report.total_tuples;

      // Step 3: Coverage is an O(1) lookup into the projection built above.
      if (covered) {
        ++report.covered_tuples;
      } else {
        ++report.uncovered_count;
        if (report.uncovered.size() >= kMaxDiagnosticTuples) continue;
        // Build the UncoveredTuple with human-readable strings.
        model::UncoveredTuple uncovered;
        uncovered.reason = "never covered";
        for (size_t i = 0; i < strength; ++i) {
          uint32_t pi = combo[i];
          uint32_t vi = value_indices[i];
          uncovered.params.push_back(params[pi].name);
          uncovered.tuple.push_back(params[pi].name + "=" + params[pi].values[vi]);
          uncovered.indices.push_back({pi, vi});
        }
        report.uncovered.push_back(std::move(uncovered));
      }
    }
  }
  report.omitted_uncovered = report.uncovered_count - report.uncovered.size();

  // Compute coverage ratio. When there are no tuples, coverage is vacuously 1.0.
  if (report.total_tuples == 0) {
    report.coverage_ratio = 1.0;
  } else {
    report.coverage_ratio =
        static_cast<double>(report.covered_tuples) / static_cast<double>(report.total_tuples);
  }

  return report;
}

namespace {

/// @brief Check whether a class tuple has at least one valid, constraint-satisfiable
///        representative value assignment.
///
/// A class tuple selects one equivalence class per parameter in @p combo. A
/// representative picks, for each such parameter, a concrete value whose class
/// matches the required class. The tuple is "satisfiable" if some choice of
/// representatives uses no invalid value and violates no constraint. Class
/// tuples with no satisfiable representative are excluded from the coverage
/// universe (mirroring the value-level invalid/constraint exclusion).
enum class ClassTupleFeasibility { kFeasible, kInfeasible, kBudgetExceeded };

/// @brief Marks a value that belongs to no class in a parameter's class domain.
constexpr uint32_t kNoClass = UINT32_MAX;

struct ClassDomain {
  std::vector<std::string> names;
  std::vector<std::vector<uint32_t>> valid_value_indices;
  /// @brief Class index per value index, or kNoClass. Resolving a value to its
  ///        class is a flat array read, never a name hash: the projection below
  ///        runs it once per (combination, test, position).
  std::vector<uint32_t> class_index_by_value;
};

ClassDomain BuildClassDomain(const model::Parameter& parameter) {
  ClassDomain domain;
  domain.class_index_by_value.assign(parameter.size(), kNoClass);
  // Name lookup is confined to this one-off build; nothing downstream hashes.
  std::unordered_map<std::string, uint32_t> index_by_name;
  for (uint32_t vi = 0; vi < parameter.size(); ++vi) {
    if (parameter.is_invalid(vi)) continue;
    const std::string& class_name = parameter.equivalence_class(vi);
    if (class_name.empty()) continue;
    auto [it, inserted] =
        index_by_name.emplace(class_name, static_cast<uint32_t>(domain.names.size()));
    if (inserted) {
      domain.names.push_back(class_name);
      domain.valid_value_indices.emplace_back();
    }
    domain.valid_value_indices[it->second].push_back(vi);
    domain.class_index_by_value[vi] = it->second;
  }
  return domain;
}

model::Error PreflightClassEnumeration(const std::vector<ClassDomain>& domains, uint32_t strength) {
  std::vector<uint32_t> sizes;
  sizes.reserve(domains.size());
  for (const auto& domain : domains) sizes.push_back(static_cast<uint32_t>(domain.names.size()));
  return PreflightWalk(
      sizes, strength,
      {"class combination metadata exceeds safety limit", "",
       "equivalence-class tuple count exceeds safety limit", "Total class tuples"});
}

ClassTupleFeasibility ClassTupleHasValidRepresentative(
    const std::vector<model::Parameter>& params, const std::vector<uint32_t>& class_param_indices,
    const std::vector<const std::vector<uint32_t>*>& candidates,
    const std::vector<model::Constraint>& constraints, std::vector<uint32_t>& assignment,
    std::vector<uint32_t>& choice, SearchStack& stack) {
  uint32_t k = static_cast<uint32_t>(class_param_indices.size());
  choice.assign(k, 0);
  // One representative exhausting its own search says nothing about the others,
  // so it must not end the enumeration: only a feasible representative, the
  // enumeration completing, or the shared budget running out decides the tuple.
  // A truncated search is remembered and reported only when no representative
  // proved feasible, so "infeasible" is returned only when every representative
  // was searched to the end.
  //
  // All the searches for this tuple draw from one budget, which is what bounds
  // the enumeration: each spends at least one node, so the loop stops after at
  // most that many representatives however large the cross product of class
  // members is. Per search the draw is capped at a single search's budget, so
  // the first representative cannot take the whole total.
  uint64_t aggregate_remaining = kMaxClassTupleSearchNodes;
  bool any_exceeded = false;
  for (;;) {
    for (uint32_t i = 0; i < k; ++i) {
      assignment[class_param_indices[i]] = (*candidates[i])[choice[i]];
    }
    SearchBudget budget;
    budget.remaining = std::min(kMaxSearchNodes, aggregate_remaining);
    const uint64_t granted = budget.remaining;
    bool violated = !HasSatisfyingCompletion(params, constraints, assignment, stack, budget);
    aggregate_remaining -= granted - budget.remaining;
    for (uint32_t i = 0; i < k; ++i) {
      assignment[class_param_indices[i]] = model::kUnassigned;
    }
    if (!violated) return ClassTupleFeasibility::kFeasible;
    if (budget.exceeded) any_exceeded = true;

    // Advance the mixed-radix choice vector.
    int pos = static_cast<int>(k) - 1;
    while (pos >= 0) {
      if (++choice[pos] < candidates[pos]->size()) break;
      choice[pos] = 0;
      --pos;
    }
    if (pos < 0) break;
    // Only now that a representative is known to be left does an empty budget
    // mean something is undecided: a search can spend its whole grant and still
    // reach a verdict, so a total exhausted by the last representative — the one
    // the enumeration ends on — leaves nothing unanswered.
    //
    // This return is also what bounds the loop by the remaining budget instead
    // of by the class cross product, which a model can make arbitrarily large.
    // It reads as redundant because nothing observable changes without it: a
    // representative reached once the total is gone is granted zero nodes, and a
    // search granted zero nodes reports exhaustion before it evaluates a single
    // constraint, so both the verdict and the constraint-evaluation count come
    // out identical either way. Only the amount of work differs, which is why no
    // assertion detects its removal.
    if (aggregate_remaining == 0) return ClassTupleFeasibility::kBudgetExceeded;
  }
  return any_exceeded ? ClassTupleFeasibility::kBudgetExceeded : ClassTupleFeasibility::kInfeasible;
}

/// @brief Class coverage of a suite, with the input row limit optional.
/// @param enforce_row_limit False only for a suite the engine generated itself.
ClassCoverageReport MeasureClassCoverage(const std::vector<model::Parameter>& params,
                                         const std::vector<model::TestCase>& tests,
                                         uint32_t strength,
                                         const std::vector<model::Constraint>& constraints,
                                         bool enforce_row_limit) {
  ClassCoverageReport report;
  uint32_t n = static_cast<uint32_t>(params.size());

  // A universe with no class tuples to cover is vacuously fully covered (1.0),
  // matching the total_class_tuples == 0 branch below and ValidateCoverage's
  // empty-universe handling. Only a genuine enumeration error keeps ratio 0.0.
  if (strength == 0 || strength > n) {
    report.coverage_ratio = 1.0;
    return report;
  }

  report.error = model::ValidateParameters(params);
  if (!report.error.ok()) return report;

  if (enforce_row_limit) {
    report.error = ValidateTestCount(tests.size());
    if (!report.error.ok()) return report;
  }

  report.error = ValidateSatisfiableModel(params, constraints);
  if (!report.error.ok()) return report;

  // Identify parameters that have equivalence classes.
  std::vector<uint32_t> class_params;
  std::vector<ClassDomain> class_domains;
  for (uint32_t i = 0; i < n; ++i) {
    if (!params[i].has_equivalence_classes()) continue;
    // A class only on invalid values leaves an empty domain, so the parameter is skipped.
    ClassDomain domain = BuildClassDomain(params[i]);
    if (domain.names.empty()) continue;
    class_params.push_back(i);
    class_domains.push_back(std::move(domain));
  }

  if (class_params.empty()) {
    report.coverage_ratio = 1.0;
    return report;
  }

  // For class coverage we consider combinations of parameters that have classes.
  // If fewer parameters have classes than the strength, use the available count.
  uint32_t class_n = static_cast<uint32_t>(class_params.size());
  uint32_t effective_strength = std::min(strength, class_n);

  report.error = PreflightClassEnumeration(class_domains, effective_strength);
  if (!report.error.ok()) return report;

  // Generate all C(class_n, effective_strength) combinations of class-enabled parameters.
  const auto combinations = util::GenerateCombinationsFlat(class_n, effective_strength);
  std::vector<const model::TestCase*> valid_tests;
  valid_tests.reserve(tests.size());
  for (const auto& test : tests) {
    if (ValidatePositiveTest(test, params, constraints).empty()) valid_tests.push_back(&test);
  }

  std::vector<uint32_t> class_indices(effective_strength);
  std::vector<uint32_t> combo_param_indices(effective_strength);
  std::vector<const std::vector<uint32_t>*> required_candidates(effective_strength);
  std::vector<uint32_t> assignment(params.size(), model::kUnassigned);
  std::vector<uint32_t> choice;
  std::vector<char> covered_flags;
  SearchStack search_stack;
  search_stack.reserve(params.size());

  // For each combination, enumerate all class tuples.
  for (size_t combo_offset = 0; combo_offset < combinations.size();
       combo_offset += effective_strength) {
    const uint32_t* combo = combinations.data() + combo_offset;
    // Resolve the global parameter indices for this class combination once.
    for (uint32_t k = 0; k < effective_strength; ++k) {
      combo_param_indices[k] = class_params[combo[k]];
    }

    // Compute the number of class tuples for this combination. Accumulate in
    // 64-bit so a large class product cannot silently wrap.
    uint64_t num_tuples = 1;
    for (uint32_t k = 0; k < effective_strength; ++k) {
      num_tuples *= class_domains[combo[k]].names.size();
    }

    // Project every valid test to one class-tuple flag once, instead of
    // rescanning the full test suite for every class tuple.
    covered_flags.assign(static_cast<size_t>(num_tuples), 0);
    for (const auto* test : valid_tests) {
      uint64_t projected = 0;
      bool in_domain = true;
      for (uint32_t k = 0; k < effective_strength; ++k) {
        const ClassDomain& domain = class_domains[combo[k]];
        uint32_t class_index = domain.class_index_by_value[test->values[class_params[combo[k]]]];
        if (class_index == kNoClass) {
          in_domain = false;
          break;
        }
        projected = projected * domain.names.size() + class_index;
      }
      if (in_domain) covered_flags[static_cast<size_t>(projected)] = 1;
    }

    // Enumerate all class tuples and check coverage.
    for (uint64_t flat = 0; flat < num_tuples; ++flat) {
      // Decode flat index into class indices.
      uint64_t remainder = flat;
      for (int i = static_cast<int>(effective_strength) - 1; i >= 0; --i) {
        uint32_t radix = static_cast<uint32_t>(class_domains[combo[i]].valid_value_indices.size());
        class_indices[i] = static_cast<uint32_t>(remainder % radix);
        remainder /= radix;
      }

      // A covered class tuple needs no representative search: the valid test
      // that covers it is itself a complete assignment of valid values
      // satisfying every constraint, and its values in this combination are
      // exactly a representative of this class tuple. Searching again can only
      // reproduce that answer — or fail to reach it within the node budget and
      // report a feasible tuple as undecidable.
      const bool covered = covered_flags[static_cast<size_t>(flat)] != 0;
      if (!covered && !constraints.empty()) {
        for (uint32_t k = 0; k < effective_strength; ++k) {
          required_candidates[k] = &class_domains[combo[k]].valid_value_indices[class_indices[k]];
        }
        auto feasibility =
            ClassTupleHasValidRepresentative(params, combo_param_indices, required_candidates,
                                             constraints, assignment, choice, search_stack);
        if (feasibility == ClassTupleFeasibility::kBudgetExceeded) {
          report.error = {
              model::Error::Code::kConstraintError, "Constraint search budget exceeded",
              "Class-tuple feasibility could not be determined within the search budget"};
          return report;
        }
        if (feasibility == ClassTupleFeasibility::kInfeasible) continue;
      }

      ++report.total_class_tuples;
      if (covered) ++report.covered_class_tuples;
    }
  }

  if (report.total_class_tuples > 0) {
    report.coverage_ratio = static_cast<double>(report.covered_class_tuples) /
                            static_cast<double>(report.total_class_tuples);
  } else {
    report.coverage_ratio = 1.0;
  }

  return report;
}

}  // namespace

ClassCoverageReport ComputeClassCoverage(const std::vector<model::Parameter>& params,
                                         const std::vector<model::TestCase>& tests,
                                         uint32_t strength,
                                         const std::vector<model::Constraint>& constraints) {
  return MeasureClassCoverage(params, tests, strength, constraints, true);
}

void AnnotateClassCoverage(model::GenerateResult& result,
                           const std::vector<model::Parameter>& params, uint32_t strength,
                           const std::vector<model::Constraint>& constraints) {
  bool has_eq_classes = false;
  for (const auto& p : params) {
    if (p.has_equivalence_classes()) {
      has_eq_classes = true;
      break;
    }
  }
  if (!has_eq_classes) {
    return;
  }

  // The row limit bounds a suite handed in, not one the engine produced.
  auto class_report = MeasureClassCoverage(params, result.tests, strength, constraints, false);
  if (!class_report.error.ok()) {
    if (result.error.ok()) result.error = class_report.error;
    result.warnings.push_back(model::SurfaceError(class_report.error).text());
    return;
  }
  result.class_coverage = model::ClassCoverage{
      class_report.total_class_tuples,
      class_report.covered_class_tuples,
      class_report.coverage_ratio,
  };
}

}  // namespace validator
}  // namespace coverwise
