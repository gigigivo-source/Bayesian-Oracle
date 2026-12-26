import artifact from "./v8ProductionModel.json";
import { CONSTITUTION_FEATURE_NAMES } from "./constitutionGuardedFeatures";
import {
  V8_MAX_GOALS,
  V8_NB_SIZE,
  V8_PROTOCOL_VERSION,
  V8_RHO,
} from "./v8Protocol";
import type {
  ConstitutionGuardedModel,
  NbRegression,
} from "./constitutionGuardedModel";

const FROZEN_TRAINING_ARCHIVE_SHA256 =
  "b9e918880b839293b866ac414114b499d279d972b33e95bd3f69755274dad218" as const;

/** Metadata is kept alongside the coefficients so a production fit cannot be
 * mistaken for a new, unvalidated experiment. */
export const V8_PRODUCTION_MODEL_METADATA = {
  schemaVersion: artifact.schemaVersion,
  protocolVersion: artifact.protocolVersion,
  selectedRidgeLambda: artifact.selectedRidgeLambda,
  trainingData: artifact.trainingData,
  trainingArchive: artifact.trainingArchive,
  trainingArchiveSha256: artifact.trainingArchiveSha256,
  freshEplExamUsedForFit: artifact.freshEplExamUsedForFit,
  status: artifact.status,
  productionDeploymentApproved: artifact.productionDeploymentApproved,
  championQualified: artifact.championQualified,
} as const;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validRegression(value: unknown): value is NbRegression {
  if (!value || typeof value !== "object") return false;
  const regression = value as Partial<NbRegression>;
  return Array.isArray(regression.coefficients) &&
    regression.coefficients.length === CONSTITUTION_FEATURE_NAMES.length + 1 &&
    regression.coefficients.every(finite) &&
    regression.size === V8_NB_SIZE &&
    regression.ridgeLambda === artifact.selectedRidgeLambda &&
    regression.converged === true &&
    finite(regression.objective);
}

/**
 * Load only the exact frozen artifact shape. A missing, partial, non-converged,
 * or wrongly parameterized file returns null; callers must then withhold V8
 * picks rather than fitting a replacement on live data.
 */
export function getV8ProductionModel(): ConstitutionGuardedModel | null {
  if (artifact.schemaVersion !== 1 || artifact.protocolVersion !== V8_PROTOCOL_VERSION ||
      artifact.selectedRidgeLambda !== 10 || artifact.trainingData !== "non-EPL only" ||
      artifact.trainingArchiveSha256 !== FROZEN_TRAINING_ARCHIVE_SHA256 ||
      artifact.freshEplExamUsedForFit !== false ||
      artifact.status !== "training_complete_fresh_exam_pending" ||
      artifact.productionDeploymentApproved !== false || artifact.championQualified !== false) return null;
  const model = artifact.model as unknown as Partial<ConstitutionGuardedModel>;
  if (!validRegression(model.home) || !validRegression(model.away) ||
      !model.scaler || !Array.isArray(model.scaler.mean) || !Array.isArray(model.scaler.scale) ||
      model.scaler.mean.length !== CONSTITUTION_FEATURE_NAMES.length ||
      model.scaler.scale.length !== CONSTITUTION_FEATURE_NAMES.length ||
      ![...model.scaler.mean, ...model.scaler.scale].every(finite) ||
      !Array.isArray(model.featureNames) ||
      model.featureNames.length !== CONSTITUTION_FEATURE_NAMES.length ||
      !CONSTITUTION_FEATURE_NAMES.every((name, index) => model.featureNames?.[index] === name) ||
      model.rho !== V8_RHO || model.maxGoals !== V8_MAX_GOALS ||
      model.trainingFixtures !== 2645) return null;
  // The scaler scale must be strictly positive; the mean may be any finite
  // number. Keep this check separate to avoid accepting a zero scale.
  if (!model.scaler.scale.every((value) => finite(value) && value > 0)) return null;
  return model as ConstitutionGuardedModel;
}
