import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createErrorReporter, flushErrors } from '@/config/rollbar.js'

// Runs the real Rollbar SDK against a local server that stands in for Flightdeck,
// to prove a report goes to ROLLBAR_ENDPOINT and not to rollbar.com.
describe('error reporting with the real Rollbar SDK', () => {
  const received: { url?: string, token?: string | string[], body: Record<string, any> }[] = []
  let server: http.Server
  let endpoint: string

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => {
        body += chunk
      })
      request.on('end', () => {
        received.push({ url: request.url, token: request.headers['x-rollbar-access-token'], body: JSON.parse(body) })
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ err: 0, result: { uuid: 'test' } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/1/item/`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('sends the report to the endpoint with the token, environment, code version and plain fields', async () => {
    vi.stubEnv('ROLLBAR_ACCESS_TOKEN', 'test-server-token')
    vi.stubEnv('ROLLBAR_ENDPOINT', endpoint)
    vi.stubEnv('ENVIRONMENT', 'staging')
    vi.stubEnv('GIT_SHA', undefined)
    vi.stubEnv('SOURCEMAP_VERSION', 'abc1234')

    const notifier = createErrorReporter()
    expect(notifier).not.toBeNull()
    notifier!.error('status-change Error', new Error('Ohh noes!!'), { oktaUserId: '00u1' })
    await flushErrors(5000, notifier)

    expect(received).toHaveLength(1)
    const [{ url, token, body }] = received
    expect(url).toBe('/api/1/item/')
    expect(token).toBe('test-server-token')
    expect(body.data).toMatchObject({
      environment: 'staging',
      code_version: 'abc1234',
      custom: { oktaUserId: '00u1' }
    })
    expect(body.data.body.trace_chain[0].exception.message).toBe('Ohh noes!!')
  })
})
