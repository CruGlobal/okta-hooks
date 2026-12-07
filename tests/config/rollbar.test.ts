import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createErrorReporter, flushErrors, FLUSH_TIMEOUT_MS } from '@/config/rollbar.js'

const { MockRollbar, mockError, mockWait } = vi.hoisted(() => {
  const mockError = vi.fn()
  const mockWait = vi.fn()
  const MockRollbar = vi.fn(function () {
    return { error: mockError, wait: mockWait }
  })
  return { MockRollbar, mockError, mockWait }
})

vi.mock('rollbar', () => ({ default: MockRollbar }))

const TOKEN = 'test-server-token'
const ENDPOINT = 'https://flightdeck.example.org/api/1/item/'

// A notifier whose wait calls back only when the test says so, or never.
const fakeNotifier = () => {
  const notifier = { wait: vi.fn<(callback: () => void) => void>() }
  const callBack = () => notifier.wait.mock.calls[0][0]()
  return { notifier: notifier as never, callBack }
}

// Starts a flush and records when it settles, so a test can advance fake timers.
const startFlush = (...args: Parameters<typeof flushErrors>) => {
  const state = { settled: false }
  void flushErrors(...args).then(() => {
    state.settled = true
  })
  return state
}

describe('error reporting', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('ROLLBAR_ACCESS_TOKEN', TOKEN)
    vi.stubEnv('ROLLBAR_ENDPOINT', ENDPOINT)
    vi.stubEnv('ENVIRONMENT', 'staging')
    vi.stubEnv('GIT_SHA', undefined)
    vi.stubEnv('SOURCEMAP_VERSION', 'abc1234')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  describe('createErrorReporter()', () => {
    it.each([['unset', undefined], ['empty', '']])('builds no notifier when the token is %s', (_label, value) => {
      vi.stubEnv('ROLLBAR_ACCESS_TOKEN', value)
      expect(createErrorReporter()).toBeNull()
      expect(MockRollbar).not.toHaveBeenCalled()
    })

    it.each([['unset', undefined], ['empty', '']])('builds no notifier when the endpoint is %s', (_label, value) => {
      vi.stubEnv('ROLLBAR_ENDPOINT', value)
      expect(createErrorReporter()).toBeNull()
      expect(MockRollbar).not.toHaveBeenCalled()
    })

    it('points the SDK at the endpoint, with the environment and the build hash as code version', () => {
      expect(createErrorReporter()).toBe(MockRollbar.mock.results[0].value)
      // Exactly these options: captureUncaught and captureUnhandledRejections stay off.
      expect(MockRollbar).toHaveBeenCalledExactlyOnceWith({
        accessToken: TOKEN,
        endpoint: ENDPOINT,
        environment: 'staging',
        codeVersion: 'abc1234'
      })
    })

    it('sends GIT_SHA as the code version when it is set', () => {
      vi.stubEnv('GIT_SHA', '0123456789abcdef')
      createErrorReporter()
      expect(MockRollbar).toHaveBeenCalledWith(expect.objectContaining({ codeVersion: '0123456789abcdef' }))
    })

    it('sends no code version when neither GIT_SHA nor SOURCEMAP_VERSION is set', () => {
      vi.stubEnv('SOURCEMAP_VERSION', undefined)
      createErrorReporter()
      expect(MockRollbar.mock.calls[0][0]).toHaveProperty('codeVersion', undefined)
    })
  })

  describe('flushErrors()', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    it('resolves at once when there is no notifier', async () => {
      await expect(flushErrors(FLUSH_TIMEOUT_MS, null)).resolves.toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('resolves when the SDK has sent everything, and leaves no timer pending', async () => {
      const { notifier, callBack } = fakeNotifier()
      const state = startFlush(FLUSH_TIMEOUT_MS, notifier)
      await vi.advanceTimersByTimeAsync(100)
      expect(state.settled).toBe(false)
      callBack()
      await vi.advanceTimersByTimeAsync(0)
      expect(state.settled).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('resolves by the time limit when the SDK never calls back', async () => {
      const { notifier } = fakeNotifier()
      const state = startFlush(500, notifier)
      await vi.advanceTimersByTimeAsync(499)
      expect(state.settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(state.settled).toBe(true)
    })

    it('waits at most 5 seconds by default', async () => {
      expect(FLUSH_TIMEOUT_MS).toBe(5000)
      const { notifier } = fakeNotifier()
      const state = startFlush(undefined, notifier)
      await vi.advanceTimersByTimeAsync(4999)
      expect(state.settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(state.settled).toBe(true)
    })
  })

  // The default export builds its notifier on first use and keeps it, so each
  // test loads a fresh copy of the module.
  describe('default export', () => {
    const load = async () => {
      vi.resetModules()
      return (await import('@/config/rollbar.js')).default
    }

    it('reports nothing and does not throw when the token or endpoint is missing', async () => {
      vi.stubEnv('ROLLBAR_ENDPOINT', undefined)
      const rollbar = await load()
      expect(() => rollbar.error('hook Error', new Error('boom'))).not.toThrow()
      await expect(rollbar.flush()).resolves.toBeUndefined()
      expect(MockRollbar).not.toHaveBeenCalled()
    })

    it('builds one notifier and passes each report to it', async () => {
      const rollbar = await load()
      const error = new Error('boom')
      rollbar.error('hook Error', error, { oktaUserId: '00u1' })
      rollbar.error('other Error', error)
      expect(MockRollbar).toHaveBeenCalledTimes(1)
      expect(mockError).toHaveBeenNthCalledWith(1, 'hook Error', error, { oktaUserId: '00u1' })
      expect(mockError).toHaveBeenNthCalledWith(2, 'other Error', error)
    })

    it('flushes through the same notifier', async () => {
      mockWait.mockImplementation((callback: () => void) => callback())
      const rollbar = await load()
      rollbar.error('hook Error', new Error('boom'))
      await expect(rollbar.flush()).resolves.toBeUndefined()
      expect(MockRollbar).toHaveBeenCalledTimes(1)
      expect(mockWait).toHaveBeenCalledTimes(1)
    })
  })
})
