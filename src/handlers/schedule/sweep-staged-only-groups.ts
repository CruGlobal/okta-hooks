import type { Context, ScheduledEvent } from 'aws-lambda'
import { Client, DefaultRequestExecutor } from '@okta/okta-sdk-nodejs'
import rollbar, { FLUSH_TIMEOUT_MS } from '../../config/rollbar.js'
import redactError from '../../utils/redact-error.js'

// A service app may activate the members of these groups, and Okta keeps a deactivated
// user's groups, so any member left past STAGED could be reactivated by that app.
const KEEP_STATUS = 'STAGED'

// okta-hooks' Okta key is a super admin, so a wrong id in OKTA_STAGED_ONLY_GROUP_IDS could
// empty any group. Only a group with one of these exact names is swept.
const STAGED_ONLY_GROUP_NAMES: ReadonlySet<string> = new Set([
  'Salesforce:Users:Cru_Org_UAT:Okta_Setup_Created',
  'Okta:Policy:Salesforce_Staged'
])

// A group id that names the wrong group would strip everyone from it, and removing a
// member also pulls the apps that group assigns. Past this, the run removes no one.
const MAX_REMOVALS_PER_GROUP = 100

// The SDK's default never gives up, even waiting out a 429. node-fetch applies this once
// to the response headers and again to the body, so one call can take twice as long.
const OKTA_REQUEST_TIMEOUT_MS = 10_000

// No new Okta call starts with less than this left, so the last call and the error
// report both finish before Lambda's timeout, which would skip the report.
const STOP_MARGIN_MS = 2 * OKTA_REQUEST_TIMEOUT_MS + FLUSH_TIMEOUT_MS + 5_000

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

export const handler = async (lambdaEvent: ScheduledEvent, context: Context): Promise<void> => {
  const okta = new Client({
    cacheMiddleware: null,
    requestExecutor: new DefaultRequestExecutor({ maxRetries: 2, requestTimeout: OKTA_REQUEST_TIMEOUT_MS })
  })
  // A deliberate large removal is a one-off manual invoke with the event
  // {"allowLargeRemoval": true}. The schedule never sets it.
  const allowLargeRemoval = (lambdaEvent as { allowLargeRemoval?: unknown } | null)?.allowLargeRemoval === true
  const outOfTime = (): boolean => context.getRemainingTimeInMillis() < STOP_MARGIN_MS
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
      if (outOfTime()) {
        logFailure(groupId, undefined, new Error('Ran out of time before sweeping this group'))
        continue
      }

      let groupName: string | undefined
      try {
        groupName = (await okta.groupApi.getGroup({ groupId })).profile?.name
      } catch (error) {
        logFailure(groupId, undefined, error)
        continue
      }
      if (groupName === undefined || !STAGED_ONLY_GROUP_NAMES.has(groupName)) {
        logFailure(
          groupId,
          undefined,
          new Error(
            `Group name ${JSON.stringify(groupName)} is not a staged-only group name, so it was not swept. ` +
              'Check this id in OKTA_STAGED_ONLY_GROUP_IDS.'
          )
        )
        continue
      }

      // each() fetches the first page before its callback can check the time.
      if (outOfTime()) {
        logFailure(groupId, undefined, new Error('Ran out of time before listing this group'))
        continue
      }

      const leaving: { id: string; status?: string }[] = []
      let overLimit = false
      let timedOut = false
      try {
        const members = await okta.groupApi.listGroupUsers({ groupId, limit: 200 })
        await members.each((user) => {
          if (outOfTime()) {
            timedOut = true
            return false
          }
          if (user.status !== KEEP_STATUS) {
            leaving.push({ id: user.id!, status: user.status })
            if (!allowLargeRemoval && leaving.length > MAX_REMOVALS_PER_GROUP) {
              overLimit = true
              return false
            }
          }
        })
      } catch (error) {
        logFailure(groupId, undefined, error)
        continue
      }

      if (timedOut) {
        logFailure(groupId, undefined, new Error('Ran out of time while listing this group, so none were removed'))
        continue
      }
      if (overLimit) {
        logFailure(
          groupId,
          undefined,
          new Error(
            `More than ${MAX_REMOVALS_PER_GROUP} members to remove, so none were removed. ` +
              'Check that this is the right group, then invoke once with {"allowLargeRemoval": true}.'
          )
        )
        continue
      }

      for (const [index, user] of leaving.entries()) {
        if (outOfTime()) {
          const left = leaving.length - index
          logFailure(groupId, undefined, new Error(`Ran out of time with ${left} member${left === 1 ? '' : 's'} still to remove`))
          break
        }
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
