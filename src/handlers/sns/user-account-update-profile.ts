import type { SNSEvent } from 'aws-lambda'
import { Client } from '@okta/okta-sdk-nodejs'
import rollbar from '../../config/rollbar.js'
import OktaEvent from '../../models/okta-event.js'
import GlobalRegistry from '../../models/global-registry.js'
import type { OktaUserProfile } from '../../types/okta.js'
import redactError from '../../utils/redact-error.js'

export const handler = async (lambdaEvent: SNSEvent): Promise<void> => {
  const okta = new Client({ cacheMiddleware: null })
  const globalRegistry = new GlobalRegistry(
    process.env.GLOBAL_REGISTRY_TOKEN!,
    process.env.GLOBAL_REGISTRY_URL!,
    okta
  )
  // Reported with an error instead of the event, which carries the person's profile.
  let oktaUserId: string | undefined
  try {
    const request = new OktaEvent(lambdaEvent.Records[0].Sns.Message)
    oktaUserId = request.userId
    const user = await okta.userApi.getUser({ userId: request.userId! })
    let hasUpdate = false

    // If login changed, and it doesn't match email, set email to the value of login and mark for update
    if (request.changedAttributes.includes('login')) {
      if (user.profile?.login !== user.profile?.email) {
        if (user.profile) {
          user.profile.email = user.profile.login
        }
        hasUpdate = true
      }
    }

    // If theKeyGuid is set and something changed, update Global Registry, mark for update if GR changed profile
    if (
      user.profile?.theKeyGuid &&
      user.status !== 'DEPROVISIONED' &&
      request.changedAttributes.length > 0
    ) {
      console.log(`Updating profile: okta=${request.userId} gr=${user.profile?.thekeyGrPersonId}`)
      if (await globalRegistry.createOrUpdateProfile(user.profile as OktaUserProfile)) {
        hasUpdate = true
      }
    }

    // Fire user update if marked for update
    if (hasUpdate) {
      await okta.userApi.updateUser({ userId: request.userId!, user })
    }
  } catch (error) {
    // Strip credentials before anything serialises this error: the rethrow below
    // reaches the Lambda runtime's log line, which the Datadog extension ships.
    rollbar.error('user.account.update_profile Error', redactError(error) as Error, { oktaUserId })
    throw error
  } finally {
    // Sends this error, or one Global Registry reported on the way, before Lambda
    // freezes the process.
    await rollbar.flush()
  }
}
