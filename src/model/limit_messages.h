/// @file limit_messages.h
/// @brief The refusals for an input over a documented count limit, worded once.
///
/// Every surface that checks a count limit -- the model layer, the CLI reader,
/// the WebAssembly binding -- reports it with these, so one over-limit input
/// reads the same whichever reader met it first. The wording is not API, so
/// this header stays out of the installed set and no installed header includes
/// it. src/ts/model/limit-messages.ts is the TypeScript half, and its test reads
/// this file to check that both spell each sentence alike.

#ifndef COVERWISE_MODEL_LIMIT_MESSAGES_H_
#define COVERWISE_MODEL_LIMIT_MESSAGES_H_

#include <cstddef>
#include <string>
#include <string_view>

#include "model/limits.h"

namespace coverwise {
namespace model {

/// @brief A model declaring more than kMaxParameters parameters.
inline std::string ParameterCountExceededMessage(size_t count) {
  return "Parameter count " + std::to_string(count) + " exceeds maximum of " +
         std::to_string(kMaxParameters);
}

/// @brief A parameter declaring more than kMaxValuesPerParameter values.
inline std::string ValueCountExceededMessage(const std::string& parameter) {
  return "Parameter '" + parameter + "' has too many values (maximum " +
         std::to_string(kMaxValuesPerParameter) + ")";
}

/// @brief A model with more than kMaxConstraints constraint expressions.
inline std::string ConstraintCountExceededMessage(size_t count) {
  return "Constraint count " + std::to_string(count) + " exceeds maximum of " +
         std::to_string(kMaxConstraints);
}

/// @brief A `tests` array of more than kMaxTests rows.
inline std::string TestCountExceededMessage(size_t count) {
  return "Test count " + std::to_string(count) + " exceeds maximum of " + std::to_string(kMaxTests);
}

/// @brief A `seeds` array of more than kMaxTests rows.
inline std::string SeedCountExceededMessage(size_t count) {
  return "Seed test count " + std::to_string(count) + " exceeds maximum of " +
         std::to_string(kMaxTests);
}

/// @brief An `existing` array of more than kMaxTests rows.
inline std::string ExistingCountExceededMessage(size_t count) {
  return "Existing test count " + std::to_string(count) + " exceeds maximum of " +
         std::to_string(kMaxTests);
}

/// @brief `existing` and `seeds` that together exceed kMaxTests rows, which
///        they share because they become one suite.
inline std::string ExistingAndSeedCountExceededMessage(size_t count) {
  return "Existing and seed test count " + std::to_string(count) + " exceeds maximum of " +
         std::to_string(kMaxTests);
}

/// @brief A row array over kMaxTests rows, chosen by the caller's key for it.
///
/// @param field `tests`, `seeds` or `existing`.
/// @param count The number of rows the caller sent.
inline std::string RowCountExceededMessage(std::string_view field, size_t count) {
  if (field == "seeds") return SeedCountExceededMessage(count);
  if (field == "existing") return ExistingCountExceededMessage(count);
  return TestCountExceededMessage(count);
}

}  // namespace model
}  // namespace coverwise

#endif  // COVERWISE_MODEL_LIMIT_MESSAGES_H_
