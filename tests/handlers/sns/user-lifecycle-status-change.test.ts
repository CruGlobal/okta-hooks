import { describe, it, expect, vi, beforeEach } from 'vitest'
import { handler } from '@/handlers/sns/user-lifecycle-status-change.js'
import rollbar from '@/config/rollbar.js'
import { settlesBeforeFlush } from '../../mocks/rollbar.js'
import { mockGetUser, mockUpdateUser } from '../../mocks/okta-sdk-nodejs.js'

import deactivateEvent from '../../fixtures/sns/user-lifecycle-deactivate.json'
import reactivateEvent from '../../fixtures/sns/user-lifecycle-reactivate.json'

const mockCreateOrUpdateProfile = vi.fn()
const mockDeleteProfile = vi.fn()

vi.mock('@/config/rollbar.js')
vi.mock('@/models/global-registry.js', () => ({
  default: vi.fn(function () {
    return {
      createOrUpdateProfile: mockCreateOrUpdateProfile,
      deleteProfile: mockDeleteProfile.mockResolvedValue(true)
    }
  })
}))
vi.mock('@okta/okta-sdk-nodejs', async () => {
  const mock = await import('../../mocks/okta-sdk-nodejs.js')
  return { Client: mock.Client, mockGetUser: mock.mockGetUser, mockUpdateUser: mock.mockUpdateUser }
})

describe('status change handler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('user.lifecycle.deactivate SNS message', () => {
    it('should delete profile from GR', async () => {
      mockGetUser.mockResolvedValue({
        status: 'DEPROVISIONED',
        profile: {}
      })

      await handler(deactivateEvent as any)
      expect(mockGetUser).toHaveBeenCalledWith({ userId: '00uo1red47olcenOx0h7' })
      expect(mockDeleteProfile).toHaveBeenCalledWith({})
      expect(mockUpdateUser).not.toHaveBeenCalled()
    })
  })

  describe('user.lifecycle.reactivate SNS message', () => {
    it('should create profile in GR', async () => {
      const user = { status: 'ACTIVE', profile: {} }
      mockGetUser.mockResolvedValue(user)
      mockCreateOrUpdateProfile.mockResolvedValue(false)

      await handler(reactivateEvent as any)
      expect(mockGetUser).toHaveBeenCalledWith({ userId: '00uo1red47olcenOx0h7' })
      expect(mockCreateOrUpdateProfile).toHaveBeenCalledWith({})
      expect(mockUpdateUser).not.toHaveBeenCalled()
    })

    it('should update okta user when profile was modified in GR', async () => {
      const user = { status: 'ACTIVE', profile: {} }
      mockGetUser.mockResolvedValue(user)
      mockCreateOrUpdateProfile.mockResolvedValue(true)

      await handler(reactivateEvent as any)
      expect(mockGetUser).toHaveBeenCalledWith({ userId: '00uo1red47olcenOx0h7' })
      expect(mockCreateOrUpdateProfile).toHaveBeenCalledWith({})
      expect(mockUpdateUser).toHaveBeenCalledWith({ userId: '00uo1red47olcenOx0h7', user })
    })
  })

  it('should send error to rollbar', async () => {
    mockGetUser.mockRejectedValue(new Error('Ohh noes!!'))
    await expect(handler(deactivateEvent as any)).rejects.toThrow('Ohh noes!!')
    // Plain fields, not the event, which carries the person's profile.
    expect(rollbar.error).toHaveBeenCalledExactlyOnceWith(
      'status-change Error',
      expect.any(Error),
      { oktaUserId: '00uo1red47olcenOx0h7', eventType: 'user.lifecycle.deactivate' }
    )
    expect(rollbar.flush).toHaveBeenCalledAfter(vi.mocked(rollbar.error))
  })

  it('should wait for the error report to send before it rethrows', async () => {
    mockGetUser.mockRejectedValue(new Error('Ohh noes!!'))
    expect(await settlesBeforeFlush(() => handler(deactivateEvent as any))).toBe(false)
  })

  it('should flush on success too, for a report Global Registry made on the way', async () => {
    mockGetUser.mockResolvedValue({ status: 'ACTIVE', profile: {} })
    mockCreateOrUpdateProfile.mockResolvedValue(false)
    expect(await settlesBeforeFlush(() => handler(reactivateEvent as any))).toBe(false)
    expect(mockCreateOrUpdateProfile).toHaveBeenCalled()
  })

  it('should skip a user Okta has already deleted', async () => {
    mockGetUser.mockRejectedValue(
      Object.assign(new Error('Okta HTTP 404 E0000007 Not found: Resource not found'), { status: 404, errorCode: 'E0000007' })
    )
    await expect(handler(deactivateEvent as any)).resolves.toBeUndefined()
    expect(mockDeleteProfile).not.toHaveBeenCalled()
    expect(mockUpdateUser).not.toHaveBeenCalled()
    expect(rollbar.error).not.toHaveBeenCalled()
  })

  it('should still report other Okta errors', async () => {
    mockGetUser.mockRejectedValue(
      Object.assign(new Error('Okta HTTP 500 E0000009 Internal Server Error'), { status: 500, errorCode: 'E0000009' })
    )
    await expect(handler(deactivateEvent as any)).rejects.toThrow('E0000009')
    expect(rollbar.error).toHaveBeenCalled()
  })
})
