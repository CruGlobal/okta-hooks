// Error reporting to Flightdeck, through the Rollbar SDK (Flightdeck speaks
// Rollbar's protocol).
//
// The Lambda Terraform module (`flightdeck = { project = "OKHOOKS", errors = true }`)
// sets ROLLBAR_ACCESS_TOKEN, ROLLBAR_ENDPOINT and ENVIRONMENT in stage and
// production. They are absent locally and in CI, which is normal: then nothing
// is reported and nothing warns about it.
import Rollbar from 'rollbar'

// The longest a handler waits for its reports to send.
export const FLUSH_TIMEOUT_MS = 5000

// A notifier, or null unless both the token and the endpoint are set.
export function createErrorReporter(): Rollbar | null {
  const { ROLLBAR_ACCESS_TOKEN, ROLLBAR_ENDPOINT } = process.env
  if (!ROLLBAR_ACCESS_TOKEN || !ROLLBAR_ENDPOINT) {
    return null
  }
  return new Rollbar({
    accessToken: ROLLBAR_ACCESS_TOKEN,
    // Without it the SDK sends to rollbar.com, where nobody sees the errors.
    endpoint: ROLLBAR_ENDPOINT,
    environment: process.env.ENVIRONMENT,
    // The commit the bundle was built from. esbuild bakes the git short hash into
    // process.env.SOURCEMAP_VERSION, so it must be written out in full here.
    codeVersion: process.env.GIT_SHA || process.env.SOURCEMAP_VERSION || undefined
  })
}

// Created on first use, then kept for the life of the Lambda environment.
let reporter: Rollbar | null | undefined

export function getErrorReporter(): Rollbar | null {
  if (reporter === undefined) {
    reporter = createErrorReporter()
  }
  return reporter
}

// Waits for queued reports to send, but never longer than `ms`. The SDK's own
// wait has no time limit. Call it before a handler returns or rethrows, or
// Lambda may freeze the process before the report goes out.
export function flushErrors(ms: number = FLUSH_TIMEOUT_MS, notifier: Rollbar | null = getErrorReporter()): Promise<void> {
  if (!notifier) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    notifier.wait(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

export default {
  // Queues one error. Extra data must be plain fields (ids, counts), never a raw
  // Lambda event or an Okta, Global Registry or MMD response: those carry
  // tokens and personal data.
  error: (...args: Parameters<Rollbar['error']>): void => {
    getErrorReporter()?.error(...args)
  },
  flush: flushErrors
}
