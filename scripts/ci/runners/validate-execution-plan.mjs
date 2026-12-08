import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { hashProjectionValue, projectPlan, validateExecutionPlan } from "./changed-scopes.mjs"

export function validatePlanEnvelope({
  planJson,
  planFile,
  planHash,
  projectionName,
  projectionValue,
  projectionHash,
}) {
  if (planJson && planFile) throw new Error("choose one execution plan input")
  const body = planFile ? readFileSync(planFile, "utf8") : planJson
  if (!body) throw new Error("CI execution plan is required")
  const plan = validateExecutionPlan(JSON.parse(body))
  if (plan.plan_hash !== planHash) throw new Error("CI execution plan envelope hash mismatch")

  if (projectionName) {
    const projections = projectPlan(plan)
    if (!Object.hasOwn(projections, projectionName) || projectionName === "projection_hashes") {
      throw new Error(`unknown CI execution plan projection: ${projectionName}`)
    }
    if (projectionValue !== undefined && projectionHash !== undefined) {
      throw new Error("choose one CI execution plan projection verifier")
    }
    if (projectionHash !== undefined) {
      if (hashProjectionValue(projections[projectionName]) !== projectionHash) {
        throw new Error(`CI execution plan projection hash mismatch: ${projectionName}`)
      }
    } else if (projections[projectionName] !== projectionValue) {
      throw new Error(`CI execution plan projection mismatch: ${projectionName}`)
    }
  }
  return plan
}

export function runCli(env = process.env) {
  const plan = validatePlanEnvelope({
    planJson: env.CI_EXECUTION_PLAN,
    planFile: env.CI_EXECUTION_PLAN_FILE,
    planHash: env.CI_PLAN_HASH,
    projectionName: env.CI_PROJECTION_NAME,
    projectionValue: env.CI_PROJECTION_VALUE,
    projectionHash: env.CI_PROJECTION_HASH,
  })
  process.stdout.write(
    `Validated execution plan ${plan.plan_hash} (schema ${plan.schema_version}, policy ${plan.policy_version}).\n`,
  )
}

export function runIfMain(metaUrl, argvPath = process.argv[1], env = process.env) {
  if (argvPath === fileURLToPath(metaUrl)) runCli(env)
}

runIfMain(import.meta.url)
