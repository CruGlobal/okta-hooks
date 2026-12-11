import { vi } from 'vitest'
import { forEach } from 'lodash'

interface MockUser {
  id: string
  profile?: Record<string, unknown>
  status?: string
  update?: () => Promise<void>
}

const values: { users: MockUser[] } = {
  users: []
}

export const setUsers = (users: MockUser[] = []) => {
  values.users = users
}

export const mockGetUser = vi.fn()
export const mockUpdateUser = vi.fn()
export const mockListUsers = vi.fn()
export const mockUnassignUserFromGroup = vi.fn()
export const mockGetGroup = vi.fn()
export const mockListGroupUsers = vi.fn(() => ({
  each: (fn: (user: MockUser) => boolean | void) => forEach(values.users, fn)
}))

export const DefaultRequestExecutor = vi.fn().mockImplementation(function (this: object, config?: object) {
  Object.assign(this, { config })
})

export const Client = vi.fn().mockImplementation(function () {
  return {
    userApi: {
      getUser: mockGetUser,
      updateUser: mockUpdateUser,
      listUsers: mockListUsers
    },
    groupApi: {
      getGroup: mockGetGroup,
      listGroupUsers: mockListGroupUsers,
      unassignUserFromGroup: mockUnassignUserFromGroup
    }
  }
})
