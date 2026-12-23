import {
  analyzeSurfaceCoverage as analyzeGenericSurfaceCoverage,
  discoverInteractiveSurfaces as discoverGenericInteractiveSurfaces,
  loadSurfaceCoverageManifest as loadGenericSurfaceCoverageManifest,
} from './lib.mjs'
import { alookConfig } from './config.mjs'

export const LEGACY_BACKLOG_HARD_CEILING = alookConfig.surfaceInventory.legacyBacklogHardCeiling
export const PRIMITIVE_WRAPPER_HARD_CEILING = alookConfig.surfaceInventory.primitiveWrapperHardCeiling
export const UNEXERCISED_OVERLAY_BACKLOG_HARD_CEILING =
  alookConfig.surfaceInventory.unexercisedOverlayBacklogHardCeiling

export function loadSurfaceCoverageManifest(manifestPath = alookConfig.surfaceInventory.manifestPath) {
  return loadGenericSurfaceCoverageManifest(manifestPath)
}

export function discoverInteractiveSurfaces(root, override = null) {
  return discoverGenericInteractiveSurfaces(root, {
    ...alookConfig.surfaceInventory,
    override,
  })
}

export function analyzeSurfaceCoverage(root, options = {}) {
  return analyzeGenericSurfaceCoverage(root, {
    ...alookConfig.surfaceInventory,
    ...options,
  })
}
