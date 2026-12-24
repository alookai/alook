import { z } from "zod";
import { stripUntrustedRuntimeConfigOverrides } from "../runtime-config";

export const UntrustedRuntimeConfigSchema = z.unknown().transform(stripUntrustedRuntimeConfigOverrides);
