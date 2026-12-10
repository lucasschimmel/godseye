import type { PlatformBuildUnavailableReason } from "@godseye/contracts";
import { z } from "zod";
import { JenkinsHttpError } from "./jenkins-client.js";

/** Reason safe to show the owner; the underlying message never leaves the API. */
export function classifyJenkinsError(error: unknown): PlatformBuildUnavailableReason {
  if (error instanceof JenkinsHttpError) {
    if (error.status === 401 || error.status === 403) return "UNAUTHORIZED";
    if (error.status === 404) return "NOT_FOUND";
    return "ERROR";
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError) return "INVALID";
  if (error instanceof DOMException && error.name === "TimeoutError") return "TIMEOUT";
  if (error instanceof Error && error.name === "TimeoutError") return "TIMEOUT";
  // An unknown stage status is a malformed answer, not an unreachable controller.
  if (error instanceof TypeError && error.message.startsWith("Unknown stage status"))
    return "INVALID";
  if (error instanceof TypeError) return "UNREACHABLE";
  return "ERROR";
}
