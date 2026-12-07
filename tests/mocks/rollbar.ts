import { vi } from 'vitest'
import rollbar from '@/config/rollbar.js'

// For tests that mock '@/config/rollbar.js'. Holds the next rollbar.flush() open,
// runs `run`, and tells whether `run` settled while the flush was still open.
// A handler that waits for its reports to send before it returns gives false.
export const settlesBeforeFlush = async (run: () => Promise<unknown>): Promise<boolean> => {
  let release: () => void = () => {}
  vi.mocked(rollbar.flush).mockReturnValueOnce(new Promise<void>((resolve) => {
    release = resolve
  }))
  let settled = false
  const done = run().then(() => {}, () => {}).finally(() => {
    settled = true
  })
  // Every mocked call answers at once, so one macrotask lets the run go as far
  // as it can.
  await new Promise((resolve) => setImmediate(resolve))
  const settledFirst = settled
  release()
  await done
  return settledFirst
}
