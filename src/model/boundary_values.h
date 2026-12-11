/// @file boundary_values.h
/// @brief The raw boundary values shared by boundary validation and expansion.

#ifndef COVERWISE_MODEL_BOUNDARY_VALUES_H_
#define COVERWISE_MODEL_BOUNDARY_VALUES_H_

#include <array>

#include "model/boundary.h"

namespace coverwise {
namespace model {

/// @brief The six values around the range ends, before any decimal snapping.
///
/// Order: min-step, min, min+step, max-step, max, max+step. Integer type steps
/// by one; float type uses config.step. Entries may be non-finite.
inline std::array<double, 6> ComputeBoundaryValues(const BoundaryConfig& config) {
  const double step = config.type == BoundaryConfig::Type::kInteger ? 1.0 : config.step;
  return {config.min_value - step, config.min_value, config.min_value + step,
          config.max_value - step, config.max_value, config.max_value + step};
}

}  // namespace model
}  // namespace coverwise

#endif  // COVERWISE_MODEL_BOUNDARY_VALUES_H_
