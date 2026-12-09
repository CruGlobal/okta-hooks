import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { forEach } from 'lodash'
import { handler } from '@/handlers/schedule/sweep-staged-only-groups.js'
import { Client, mockListGroupUsers, mockUnassignUserFromGroup } from '../../mocks/okta-sdk-nodejs.js'
import rollbar from '@/config/rollbar.js'

vi.mock('@/config/rollbar.js')
vi.mock('@okta/okta-sdk-nodejs', async () => {
  const mock = await import('../../mocks/okta-sdk-nodejs.js')
  return { Client: mock.Client }
})

type Member = { id: string; status: string }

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
    mockUnassignUserFromGroup.mockReset()
    mockUnassignUserFromGroup.mockResolvedValue(undefined)
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', 'group-a')
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    logError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    log.mockRestore()
    logError.mockRestore()
  })

  it('throws and reports to Rollbar when OKTA_STAGED_ONLY_GROUP_IDS is not set', async () => {
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', '')
    setGroups({})
    await expect(handler({} as any)).rejects.toThrow('OKTA_STAGED_ONLY_GROUP_IDS is not set')
    expect(mockListGroupUsers).not.toHaveBeenCalled()
    expect(rollbar.error).toHaveBeenCalled()
  })

  it('throws when OKTA_STAGED_ONLY_GROUP_IDS is missing from the environment', async () => {
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', undefined)
    setGroups({})
    await expect(handler({} as any)).rejects.toThrow('OKTA_STAGED_ONLY_GROUP_IDS is not set')
    expect(mockListGroupUsers).not.toHaveBeenCalled()
  })

  it('treats a value with only commas and spaces as not set', async () => {
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', ' , ,')
    setGroups({})
    await expect(handler({} as any)).rejects.toThrow('OKTA_STAGED_ONLY_GROUP_IDS is not set')
    expect(mockListGroupUsers).not.toHaveBeenCalled()
  })

  it('lists every configured group, ignoring spaces and empty entries', async () => {
    vi.stubEnv('OKTA_STAGED_ONLY_GROUP_IDS', ' group-a, group-b ,')
    setGroups({ 'group-a': [], 'group-b': [] })
    await handler({} as any)
    expect(Client).toHaveBeenCalledWith({ cacheMiddleware: null })
    expect(mockListGroupUsers).toHaveBeenCalledTimes(2)
    expect(mockListGroupUsers).toHaveBeenCalledWith({ groupId: 'group-a', limit: 200 })
    expect(mockListGroupUsers).toHaveBeenCalledWith({ groupId: 'group-b', limit: 200 })
  })

  it('does nothing and logs nothing when every member is STAGED', async () => {
    setGroups({ 'group-a': [{ id: 'u1', status: 'STAGED' }, { id: 'u2', status: 'STAGED' }] })
    await handler({} as any)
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
    await handler({} as any)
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
    await handler({} as any)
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
    await handler({} as any)
    expect(order).toEqual(['list u1', 'list u2', 'remove u1', 'remove u2'])
  })

  it('logs one JSON line for each member it removes', async () => {
    setGroups({ 'group-a': [{ id: 'u1', status: 'ACTIVE' }, { id: 'u2', status: 'STAGED' }] })
    await handler({} as any)
    expect(log).toHaveBeenCalledTimes(1)
    expect(JSON.parse(log.mock.calls[0][0] as string)).toEqual({
      event: 'staged_only_group_member_removed',
      groupId: 'group-a',
      userId: 'u1',
      status: 'ACTIVE'
    })
  })

  it('keeps going after a removal fails, then throws and reports to Rollbar', async () => {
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
    await expect(handler({} as any)).rejects.toThrow('1 failure')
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
    await expect(handler({} as any)).rejects.toThrow('1 failure')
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
    setGroups({ 'group-a': [{ id: 'u1', status: 'ACTIVE' }, { id: 'u2', status: 'ACTIVE' }] })
    mockUnassignUserFromGroup.mockRejectedValueOnce(new Error('E0000006')).mockRejectedValueOnce('socket hang up')
    await expect(handler({} as any)).rejects.toThrow('2 failures')
    expect(JSON.parse(logError.mock.calls[1][0] as string)).toEqual({
      event: 'staged_only_group_sweep_failed',
      groupId: 'group-a',
      userId: 'u2',
      error: 'socket hang up'
    })
  })

  it('strips credentials from a failure before reporting it', async () => {
    const failure = Object.assign(new Error('Ohh noes!!'), {
      request: { headers: { Authorization: 'SSWS secret-token' } }
    })
    setGroups({ 'group-a': failure })
    await expect(handler({} as any)).rejects.toThrow('1 failure')
    expect(failure.request.headers.Authorization).toBe('[REDACTED]')
  })
})
