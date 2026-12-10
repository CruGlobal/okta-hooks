import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Context } from 'aws-lambda'
import { forEach } from 'lodash'
import { handler } from '@/handlers/schedule/sweep-staged-only-groups.js'
import {
  Client,
  DefaultRequestExecutor,
  mockGetGroup,
  mockListGroupUsers,
  mockUnassignUserFromGroup
} from '../../mocks/okta-sdk-nodejs.js'
import rollbar from '@/config/rollbar.js'
import { settlesBeforeFlush } from '../../mocks/rollbar.js'

vi.mock('@/config/rollbar.js')
vi.mock('@okta/okta-sdk-nodejs', async () => {
  const mock = await import('../../mocks/okta-sdk-nodejs.js')
  return { Client: mock.Client, DefaultRequestExecutor: mock.DefaultRequestExecutor }
})

type Member = { id: string; status?: string }

const UAT_GROUP_NAME = 'Salesforce:Users:Cru_Org_UAT:Okta_Setup_Created'
const PROD_GROUP_NAME = 'Okta:Policy:Salesforce_Staged'

// Time left in the Lambda run, read on every call so a test can change it mid-run.
let remainingMs = 120_000
const ctx = (): Context => ({ getRemainingTimeInMillis: () => remainingMs }) as unknown as Context

const setGroupNames = (names: Record<string, string | undefined | Error>) => {
  mockGetGroup.mockImplementation(async ({ groupId }: { groupId: string }) => {
    const name = groupId in names ? names[groupId] : PROD_GROUP_NAME
    if (name instanceof Error) {
      throw name
    }
    return { id: groupId, profile: { name } }
  })
}

const members = (count: number, status = 'ACTIVE'): Member[] =>
  Array.from({ length: count }, (_, i) => ({ id: `${status}-${i}`, status }))

const oktaError = (status: number, errorCode: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`Okta HTTP ${status} ${errorCode} Something went wrong`), { status, errorCode, ...extra })

const setGroups = (groups: Record<string, Member[] | Error>) => {
  mockListGroupUsers.mockImplementation((({ groupId }: { groupId: string }) => {
    const members = groups[groupId]
    if (members instanceof Error) {
      return { each: vi.fn().mockRejectedValue(members) }
    }
    return { each: (fn: (user: Member) => boolean | void) => forEach(members ?? [], fn) }
  }) as any)
}

describe('sweep-staged-only-groups handler', () => {
  let log: ReturnType<typeof vi.spyOn>
  let logError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    mockListGroupUsers.mockReset()
    mockUnassignUserFromGroup.mockReset()
    mockUnassignUserFromGroup.mockResolvedValue(undefined)
    mockGetGroup.mockReset()
    setGroupNames({})
    remainingMs = 120_000
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', 'group-a')
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    logError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    log.mockRestore()
    logError.mockRestore()
  })

  it('throws and reports the error when OKTA_STAGED_ONLY_GROUP_IDS is not set', async () => {
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', '')
    setGroups({})
    await expect(handler({} as any, ctx())).rejects.toThrow('OKTA_STAGED_ONLY_GROUP_IDS is not set')
    expect(mockListGroupUsers).not.toHaveBeenCalled()
    expect(rollbar.error)
      .toHaveBeenCalledExactlyOnceWith('sweep-staged-only-groups Error', expect.any(Error), { allowLargeRemoval: false })
    expect(rollbar.flush).toHaveBeenCalledAfter(vi.mocked(rollbar.error))
  })

  it('reports whether the failed run allowed a large removal', async () => {
    setGroups({ 'group-a': new Error('Ohh noes!!') })
    await expect(handler({ allowLargeRemoval: true } as any, ctx())).rejects.toThrow('1 failure')
    expect(rollbar.error)
      .toHaveBeenCalledExactlyOnceWith('sweep-staged-only-groups Error', expect.any(Error), { allowLargeRemoval: true })
  })

  it('waits for the error report to send before it rethrows', async () => {
    setGroups({ 'group-a': new Error('Ohh noes!!') })
    expect(await settlesBeforeFlush(() => handler({} as any, ctx()))).toBe(false)
  })

  it('throws when OKTA_STAGED_ONLY_GROUP_IDS is missing from the environment', async () => {
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', undefined)
    setGroups({})
    await expect(handler({} as any, ctx())).rejects.toThrow('OKTA_STAGED_ONLY_GROUP_IDS is not set')
    expect(mockListGroupUsers).not.toHaveBeenCalled()
  })

  it('treats a value with only commas and spaces as not set', async () => {
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', ' , ,')
    setGroups({})
    await expect(handler({} as any, ctx())).rejects.toThrow('OKTA_STAGED_ONLY_GROUP_IDS is not set')
    expect(mockListGroupUsers).not.toHaveBeenCalled()
  })

  it('lists every configured group, ignoring spaces and empty entries', async () => {
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', ' group-a, group-b ,')
    setGroups({ 'group-a': [], 'group-b': [] })
    await handler({} as any, ctx())
    expect(mockListGroupUsers).toHaveBeenCalledTimes(2)
    expect(mockListGroupUsers).toHaveBeenCalledWith({ groupId: 'group-a', limit: 200 })
    expect(mockListGroupUsers).toHaveBeenCalledWith({ groupId: 'group-b', limit: 200 })
  })

  it('does nothing and logs nothing when every member is STAGED', async () => {
    setGroups({ 'group-a': [{ id: 'u1', status: 'STAGED' }, { id: 'u2', status: 'STAGED' }] })
    await handler({} as any, ctx())
    expect(mockUnassignUserFromGroup).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
    expect(rollbar.error).not.toHaveBeenCalled()
  })

  it('removes every member that is not STAGED and keeps the STAGED ones', async () => {
    const statuses = [
      'ACTIVE',
      'PROVISIONED',
      'DEPROVISIONED',
      'SUSPENDED',
      'RECOVERY',
      'LOCKED_OUT',
      'PASSWORD_EXPIRED'
    ]
    setGroups({
      'group-a': [
        { id: 'staged-1', status: 'STAGED' },
        ...statuses.map((status) => ({ id: `u-${status}`, status })),
        { id: 'staged-2', status: 'STAGED' }
      ]
    })
    await handler({} as any, ctx())
    expect(mockUnassignUserFromGroup).toHaveBeenCalledTimes(statuses.length)
    for (const status of statuses) {
      expect(mockUnassignUserFromGroup).toHaveBeenCalledWith({ groupId: 'group-a', userId: `u-${status}` })
    }
    expect(mockUnassignUserFromGroup).not.toHaveBeenCalledWith({ groupId: 'group-a', userId: 'staged-1' })
    expect(mockUnassignUserFromGroup).not.toHaveBeenCalledWith({ groupId: 'group-a', userId: 'staged-2' })
  })

  it('removes members from each group they are in', async () => {
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', 'group-a,group-b')
    setGroups({
      'group-a': [{ id: 'u1', status: 'ACTIVE' }],
      'group-b': [{ id: 'u2', status: 'DEPROVISIONED' }, { id: 'u3', status: 'STAGED' }]
    })
    await handler({} as any, ctx())
    expect(mockUnassignUserFromGroup).toHaveBeenCalledTimes(2)
    expect(mockUnassignUserFromGroup).toHaveBeenCalledWith({ groupId: 'group-a', userId: 'u1' })
    expect(mockUnassignUserFromGroup).toHaveBeenCalledWith({ groupId: 'group-b', userId: 'u2' })
  })

  it('finishes listing a group before removing anyone from it', async () => {
    const order: string[] = []
    mockListGroupUsers.mockImplementation((() => ({
      each: async (fn: (user: Member) => boolean | void) => {
        for (const user of [{ id: 'u1', status: 'ACTIVE' }, { id: 'u2', status: 'ACTIVE' }]) {
          order.push(`list ${user.id}`)
          fn(user)
        }
      }
    })) as any)
    mockUnassignUserFromGroup.mockImplementation(async ({ userId }: { userId: string }) => {
      order.push(`remove ${userId}`)
    })
    await handler({} as any, ctx())
    expect(order).toEqual(['list u1', 'list u2', 'remove u1', 'remove u2'])
  })

  it('logs one JSON line for each member it removes', async () => {
    setGroups({ 'group-a': [{ id: 'u1', status: 'ACTIVE' }, { id: 'u2', status: 'STAGED' }] })
    await handler({} as any, ctx())
    expect(log).toHaveBeenCalledTimes(1)
    expect(JSON.parse(log.mock.calls[0][0] as string)).toEqual({
      event: 'staged_only_group_member_removed',
      groupId: 'group-a',
      userId: 'u1',
      status: 'ACTIVE'
    })
  })

  it('keeps going after a removal fails, then throws and reports the error', async () => {
    setGroups({
      'group-a': [
        { id: 'u1', status: 'ACTIVE' },
        { id: 'u2', status: 'ACTIVE' },
        { id: 'u3', status: 'ACTIVE' }
      ]
    })
    mockUnassignUserFromGroup
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('E0000006'))
      .mockResolvedValueOnce(undefined)
    await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
    expect(mockUnassignUserFromGroup).toHaveBeenCalledTimes(3)
    expect(mockUnassignUserFromGroup).toHaveBeenCalledWith({ groupId: 'group-a', userId: 'u3' })
    expect(log).toHaveBeenCalledTimes(2)
    expect(logError).toHaveBeenCalledTimes(1)
    expect(JSON.parse(logError.mock.calls[0][0] as string)).toEqual({
      event: 'staged_only_group_sweep_failed',
      groupId: 'group-a',
      userId: 'u2',
      error: 'E0000006'
    })
    expect(rollbar.error).toHaveBeenCalled()
  })

  it('still sweeps the next group when listing one group fails', async () => {
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', 'group-a,group-b')
    setGroups({
      'group-a': new Error('Ohh noes!!'),
      'group-b': [{ id: 'u2', status: 'ACTIVE' }]
    })
    await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
    expect(mockUnassignUserFromGroup).toHaveBeenCalledTimes(1)
    expect(mockUnassignUserFromGroup).toHaveBeenCalledWith({ groupId: 'group-b', userId: 'u2' })
    expect(JSON.parse(logError.mock.calls[0][0] as string)).toEqual({
      event: 'staged_only_group_sweep_failed',
      groupId: 'group-a',
      error: 'Ohh noes!!'
    })
    expect(rollbar.error).toHaveBeenCalled()
  })

  it('counts every failure, including a rejection that is not an Error', async () => {
    setGroups({ 'group-a': members(3) })
    mockUnassignUserFromGroup
      .mockRejectedValueOnce(new Error('E0000006'))
      .mockRejectedValueOnce('socket hang up')
      .mockRejectedValueOnce(null)
    await expect(handler({} as any, ctx())).rejects.toThrow('3 failures')
    expect(JSON.parse(logError.mock.calls[1][0] as string)).toEqual({
      event: 'staged_only_group_sweep_failed',
      groupId: 'group-a',
      userId: 'ACTIVE-1',
      error: 'socket hang up'
    })
    expect(JSON.parse(logError.mock.calls[2][0] as string)).toEqual({
      event: 'staged_only_group_sweep_failed',
      groupId: 'group-a',
      userId: 'ACTIVE-2',
      error: 'null'
    })
  })

  it('never logs or reports the credentials an error carries', async () => {
    setGroups({ 'group-a': [{ id: 'u1', status: 'ACTIVE' }] })
    mockUnassignUserFromGroup.mockRejectedValueOnce(
      oktaError(403, 'E0000006', { request: { headers: { Authorization: 'SSWS secret-token' } } })
    )
    await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
    const output = JSON.stringify([log.mock.calls, logError.mock.calls, vi.mocked(rollbar.error).mock.calls])
    expect(output).not.toContain('secret-token')
  })

  it('logs the Okta HTTP status, error code and error id with a failure', async () => {
    setGroups({ 'group-a': [{ id: 'u1', status: 'ACTIVE' }] })
    mockUnassignUserFromGroup.mockRejectedValueOnce(oktaError(403, 'E0000006', { errorId: 'oae123' }))
    await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
    expect(JSON.parse(logError.mock.calls[0][0] as string)).toEqual({
      event: 'staged_only_group_sweep_failed',
      groupId: 'group-a',
      userId: 'u1',
      httpStatus: 403,
      errorCode: 'E0000006',
      errorId: 'oae123',
      error: 'Okta HTTP 403 E0000006 Something went wrong'
    })
  })

  it('treats a member Okta already deleted as gone, not as a failure', async () => {
    setGroups({ 'group-a': [{ id: 'u1', status: 'DEPROVISIONED' }] })
    mockUnassignUserFromGroup.mockRejectedValueOnce(oktaError(404, 'E0000007'))
    await handler({} as any, ctx())
    expect(logError).not.toHaveBeenCalled()
    expect(rollbar.error).not.toHaveBeenCalled()
    expect(JSON.parse(log.mock.calls[0][0] as string)).toEqual({
      event: 'staged_only_group_member_already_gone',
      groupId: 'group-a',
      userId: 'u1'
    })
  })

  it('counts a 404 with no Okta error code as a failure', async () => {
    setGroups({ 'group-a': [{ id: 'u1', status: 'ACTIVE' }] })
    mockUnassignUserFromGroup.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { status: 404 }))
    await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
  })

  it('counts a failed listing as a failure, even one Okta answers with E0000007', async () => {
    setGroups({ 'group-a': oktaError(404, 'E0000007') })
    await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
    expect(JSON.parse(logError.mock.calls[0][0] as string)).toMatchObject({
      event: 'staged_only_group_sweep_failed',
      groupId: 'group-a',
      errorCode: 'E0000007'
    })
  })

  it('removes a member whose status is missing', async () => {
    setGroups({ 'group-a': [{ id: 'u1' }] })
    await handler({} as any, ctx())
    expect(mockUnassignUserFromGroup).toHaveBeenCalledWith({ groupId: 'group-a', userId: 'u1' })
  })

  it('removes no one from a group whose listing fails partway', async () => {
    mockListGroupUsers.mockImplementation((() => ({
      each: async (fn: (user: Member) => boolean | void) => {
        fn({ id: 'u1', status: 'ACTIVE' })
        throw oktaError(500, 'E0000009')
      }
    })) as any)
    await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
    expect(mockUnassignUserFromGroup).not.toHaveBeenCalled()
  })

  it('removes members one at a time', async () => {
    setGroups({ 'group-a': [{ id: 'u1', status: 'ACTIVE' }, { id: 'u2', status: 'ACTIVE' }] })
    let release: () => void = () => {}
    mockUnassignUserFromGroup.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    const run = handler({} as any, ctx())
    await new Promise((resolve) => setImmediate(resolve))
    expect(mockUnassignUserFromGroup).toHaveBeenCalledTimes(1)
    release()
    await run
    expect(mockUnassignUserFromGroup).toHaveBeenCalledTimes(2)
  })

  describe('removal limit', () => {
    it('removes up to 100 members from a group, not counting the STAGED ones', async () => {
      setGroups({ 'group-a': [...members(100), ...members(50, 'STAGED')] })
      await handler({} as any, ctx())
      expect(mockUnassignUserFromGroup).toHaveBeenCalledTimes(100)
      expect(logError).not.toHaveBeenCalled()
    })

    it('removes no one from a group with more than 100 to remove, and still sweeps the others', async () => {
      vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', 'group-a,group-b')
      setGroups({
        'group-a': members(101),
        'group-b': [{ id: 'b1', status: 'ACTIVE' }]
      })
      await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
      expect(mockUnassignUserFromGroup).toHaveBeenCalledTimes(1)
      expect(mockUnassignUserFromGroup).toHaveBeenCalledWith({ groupId: 'group-b', userId: 'b1' })
      const line = JSON.parse(logError.mock.calls[0][0] as string)
      expect(line).toMatchObject({ event: 'staged_only_group_sweep_failed', groupId: 'group-a' })
      expect(line.error).toContain('More than 100')
      expect(line.error).toContain('{"allowLargeRemoval": true}')
      expect(rollbar.error).toHaveBeenCalled()
    })

    it('stops listing a group once it has more than 100 to remove', async () => {
      let listed = 0
      mockListGroupUsers.mockImplementation((() => ({
        each: (fn: (user: Member) => boolean | void) =>
          forEach([...members(20, 'STAGED'), ...members(1000)], (user) => {
            listed++
            return fn(user)
          })
      })) as any)
      await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
      expect(listed).toBe(121)
      expect(mockUnassignUserFromGroup).not.toHaveBeenCalled()
    })

    it('lists the whole group when invoked with {"allowLargeRemoval": true}', async () => {
      let listed = 0
      mockListGroupUsers.mockImplementation((() => ({
        each: (fn: (user: Member) => boolean | void) =>
          forEach(members(300), (user) => {
            listed++
            return fn(user)
          })
      })) as any)
      await handler({ allowLargeRemoval: true } as any, ctx())
      expect(listed).toBe(300)
      expect(mockUnassignUserFromGroup).toHaveBeenCalledTimes(300)
    })

    it('removes more than 100 when invoked with {"allowLargeRemoval": true}', async () => {
      setGroups({ 'group-a': members(150) })
      await handler({ allowLargeRemoval: true } as any, ctx())
      expect(mockUnassignUserFromGroup).toHaveBeenCalledTimes(150)
    })

    it('ignores an allowLargeRemoval that is not exactly true', async () => {
      setGroups({ 'group-a': members(150) })
      await expect(handler({ allowLargeRemoval: 'true' } as any, ctx())).rejects.toThrow('1 failure')
      expect(mockUnassignUserFromGroup).not.toHaveBeenCalled()
    })
  })

  describe('group name check', () => {
    it('sweeps the Cru Org UAT and Cru Org staged groups', async () => {
      vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', 'group-uat,group-prod')
      setGroupNames({ 'group-uat': UAT_GROUP_NAME, 'group-prod': PROD_GROUP_NAME })
      setGroups({ 'group-uat': [{ id: 'u1', status: 'ACTIVE' }], 'group-prod': [{ id: 'u2', status: 'ACTIVE' }] })
      await handler({} as any, ctx())
      expect(mockGetGroup).toHaveBeenCalledWith({ groupId: 'group-uat' })
      expect(mockGetGroup).toHaveBeenCalledWith({ groupId: 'group-prod' })
      expect(mockUnassignUserFromGroup).toHaveBeenCalledWith({ groupId: 'group-uat', userId: 'u1' })
      expect(mockUnassignUserFromGroup).toHaveBeenCalledWith({ groupId: 'group-prod', userId: 'u2' })
    })

    it('never lists a group with any other name, counts it as a failure, and still sweeps the others', async () => {
      vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', 'group-a,group-b')
      setGroupNames({ 'group-a': 'Okta:Admins:Everyone' })
      setGroups({ 'group-a': [{ id: 'a1', status: 'ACTIVE' }], 'group-b': [{ id: 'b1', status: 'ACTIVE' }] })
      await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
      expect(mockListGroupUsers).not.toHaveBeenCalledWith(expect.objectContaining({ groupId: 'group-a' }))
      expect(mockUnassignUserFromGroup).toHaveBeenCalledExactlyOnceWith({ groupId: 'group-b', userId: 'b1' })
      const line = JSON.parse(logError.mock.calls[0][0] as string)
      expect(line).toMatchObject({ event: 'staged_only_group_sweep_failed', groupId: 'group-a' })
      expect(line.error).toContain('Okta:Admins:Everyone')
      expect(line.error).toContain('OKTA_STAGED_ONLY_GROUP_IDS')
      expect(rollbar.error).toHaveBeenCalled()
    })

    it('matches the name exactly', async () => {
      vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', 'group-a,group-b,group-c')
      setGroupNames({
        'group-a': PROD_GROUP_NAME.toLowerCase(),
        'group-b': `${UAT_GROUP_NAME}_Old`,
        'group-c': ` ${PROD_GROUP_NAME}`
      })
      setGroups({ 'group-a': members(1), 'group-b': members(1), 'group-c': members(1) })
      await expect(handler({} as any, ctx())).rejects.toThrow('3 failures')
      expect(mockListGroupUsers).not.toHaveBeenCalled()
    })

    it('counts a group with no name as a failure', async () => {
      setGroupNames({ 'group-a': undefined })
      setGroups({ 'group-a': members(1) })
      await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
      expect(mockListGroupUsers).not.toHaveBeenCalled()
    })

    it('checks the name even when invoked with {"allowLargeRemoval": true}', async () => {
      setGroupNames({ 'group-a': 'Okta:Admins:Everyone' })
      setGroups({ 'group-a': members(1) })
      await expect(handler({ allowLargeRemoval: true } as any, ctx())).rejects.toThrow('1 failure')
      expect(mockUnassignUserFromGroup).not.toHaveBeenCalled()
    })

    it('counts a group Okta cannot find as a failure and never lists it', async () => {
      setGroupNames({ 'group-a': oktaError(404, 'E0000007') })
      setGroups({ 'group-a': members(1) })
      await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
      expect(mockListGroupUsers).not.toHaveBeenCalled()
      expect(JSON.parse(logError.mock.calls[0][0] as string)).toMatchObject({
        event: 'staged_only_group_sweep_failed',
        groupId: 'group-a',
        errorCode: 'E0000007'
      })
    })
  })

  describe('time limit', () => {
    it('gives each Okta call a 10 s limit, retries included', async () => {
      setGroups({ 'group-a': [] })
      await handler({} as any, ctx())
      expect(DefaultRequestExecutor).toHaveBeenCalledWith({ maxRetries: 2, requestTimeout: 10_000 })
      const executor = vi.mocked(DefaultRequestExecutor).mock.instances[0]
      expect(Client).toHaveBeenCalledWith({ cacheMiddleware: null, requestExecutor: executor })
    })

    it('sweeps normally with exactly 30 s left', async () => {
      remainingMs = 30_000
      setGroups({ 'group-a': members(2) })
      await handler({} as any, ctx())
      expect(mockUnassignUserFromGroup).toHaveBeenCalledTimes(2)
    })

    it('starts no group once less than 30 s is left, and counts each one as a failure', async () => {
      remainingMs = 29_999
      vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', 'group-a,group-b')
      setGroups({ 'group-a': members(1), 'group-b': members(1) })
      await expect(handler({} as any, ctx())).rejects.toThrow('2 failures')
      expect(mockGetGroup).not.toHaveBeenCalled()
      expect(mockListGroupUsers).not.toHaveBeenCalled()
      expect(logError.mock.calls.map((call) => JSON.parse(call[0] as string))).toEqual([
        expect.objectContaining({ groupId: 'group-a', error: expect.stringContaining('Ran out of time') }),
        expect.objectContaining({ groupId: 'group-b', error: expect.stringContaining('Ran out of time') })
      ])
      expect(rollbar.error).toHaveBeenCalled()
      expect(rollbar.flush).toHaveBeenCalledAfter(vi.mocked(rollbar.error))
    })

    it('lists no group once reading its name leaves less than 30 s', async () => {
      setGroups({ 'group-a': members(1) })
      mockGetGroup.mockImplementationOnce(async ({ groupId }: { groupId: string }) => {
        remainingMs = 29_999
        return { id: groupId, profile: { name: PROD_GROUP_NAME } }
      })
      await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
      expect(mockListGroupUsers).not.toHaveBeenCalled()
      expect(JSON.parse(logError.mock.calls[0][0] as string)).toMatchObject({
        groupId: 'group-a',
        error: expect.stringContaining('Ran out of time')
      })
    })

    it('stops listing when time runs short and removes no one from that group', async () => {
      let listed = 0
      mockListGroupUsers.mockImplementation((() => ({
        each: (fn: (user: Member) => boolean | void) =>
          forEach(members(3), (user, i) => {
            listed++
            if (i === 1) {
              remainingMs = 29_999
            }
            return fn(user)
          })
      })) as any)
      await expect(handler({} as any, ctx())).rejects.toThrow('1 failure')
      expect(listed).toBe(2)
      expect(mockUnassignUserFromGroup).not.toHaveBeenCalled()
      expect(JSON.parse(logError.mock.calls[0][0] as string).error).toContain('Ran out of time')
    })

    it('stops removing when time runs short and counts the members left as one failure', async () => {
      vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', 'group-a,group-b')
      setGroups({ 'group-a': members(3), 'group-b': members(1) })
      mockUnassignUserFromGroup.mockImplementationOnce(async () => {
        remainingMs = 29_999
      })
      await expect(handler({} as any, ctx())).rejects.toThrow('2 failures')
      expect(mockUnassignUserFromGroup).toHaveBeenCalledExactlyOnceWith({ groupId: 'group-a', userId: 'ACTIVE-0' })
      const lines = logError.mock.calls.map((call) => JSON.parse(call[0] as string))
      expect(lines[0]).toMatchObject({ groupId: 'group-a' })
      expect(lines[0].error).toContain('Ran out of time with 2 members')
      expect(lines[1]).toMatchObject({ groupId: 'group-b' })
      expect(lines[1].error).toContain('Ran out of time')
    })
  })
})
