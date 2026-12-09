import type { ScheduledEvent } from 'aws-lambda'
import { Client } from '@okta/okta-sdk-nodejs'
import rollbar from '../../config/rollbar.js'
import redactError from '../../utils/redact-error.js'

// A service app may activate the members of these groups, and Okta keeps a deactivated
// user's groups, so any member left past STAGED could be reactivated by that app.
const KEEP_STATUS = 'STAGED'

// A group id that names the wrong group would strip everyone from it, and removing a
// member also pulls the apps that group assigns. Past this, the run removes no one.
const MAX_REMOVALS_PER_GROUP = 100

interface OktaErrorFields {
  status?: number
  errorCode?: string
  errorId?: string
}

const parseGroupIds = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '')

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// Okta E0000007 (resource not found): the user was deleted after the listing, which
// also ended their group membership.
const isOktaNotFound = (error: unknown): boolean => (error as OktaErrorFields | null)?.errorCode === 'E0000007'

export const handler = async (lambdaEvent: ScheduledEvent): Promise<void> => {
  const okta = new Client({ cacheMiddleware: null })
  // A deliberate large removal is a one-off manual invoke with the event
  // {"allowLargeRemoval": true}. The schedule never sets it.
  const allowLargeRemoval = (lambdaEvent as { allowLargeRemoval?: unknown } | null)?.allowLargeRemoval === true
  try {
    const groupIds = parseGroupIds(process.env.OKTA_STAGED_ONLY_GROUP_IDS)
    if (groupIds.length === 0) {
      throw new Error('OKTA_STAGED_ONLY_GROUP_IDS is not set')
    }

    let failures = 0
    const logFailure = (groupId: string, userId: string | undefined, error: unknown): void => {
      failures++
      const { status, errorCode, errorId } = (error ?? {}) as OktaErrorFields
      console.error(
        JSON.stringify({
          event: 'staged_only_group_sweep_failed',
          groupId,
          userId,
          httpStatus: status,
          errorCode,
          errorId,
          error: errorMessage(error)
        })
      )
    }

    for (const groupId of groupIds) {
      const leaving: { id: string; status?: string }[] = []
      try {
        const members = await okta.groupApi.listGroupUsers({ groupId, limit: 200 })
        await members.each((user) => {
          if (user.status !== KEEP_STATUS) {
            leaving.push({ id: user.id!, status: user.status })
          }
        })
      } catch (error) {
        logFailure(groupId, undefined, error)
        continue
      }

      if (leaving.length > MAX_REMOVALS_PER_GROUP && !allowLargeRemoval) {
        logFailure(
          groupId,
          undefined,
          new Error(
            `${leaving.length} members to remove is over the limit of ${MAX_REMOVALS_PER_GROUP}, so none were removed. ` +
              'Check that this is the right group, then invoke once with {"allowLargeRemoval": true}.'
          )
        )
        continue
      }

      for (const user of leaving) {
        try {
          await okta.groupApi.unassignUserFromGroup({ groupId, userId: user.id })
          console.log(
            JSON.stringify({
              event: 'staged_only_group_member_removed',
              groupId,
              userId: user.id,
              status: user.status
            })
          )
        } catch (error) {
          if (isOktaNotFound(error)) {
            console.log(JSON.stringify({ event: 'staged_only_group_member_already_gone', groupId, userId: user.id }))
          } else {
            logFailure(groupId, user.id, error)
          }
        }
      }
    }

    if (failures > 0) {
      throw new Error(
        `Staged-only group sweep had ${failures} failure${failures === 1 ? '' : 's'}; each is logged as staged_only_group_sweep_failed`
      )
    }
  } catch (error) {
    // Strip credentials before anything serialises this error: the rethrow below
    // reaches the Lambda runtime's log line, which the Datadog extension ships.
    rollbar.error('sweep-staged-only-groups Error', redactError(error) as Error, { allowLargeRemoval })
    await rollbar.flush()
    throw error
  }
}
