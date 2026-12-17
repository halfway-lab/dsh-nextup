/** Fire-and-forget feedback transport for the composer surfaces. */
import {
  NEXTUP_FEEDBACK_ROUTE_PATH,
  NEXTUP_ROUTE_METHOD,
  type NextUpFeedbackPayload,
} from '../rpc-contract.ts'

/**
 * Record one feedback signal. Transport failure is deliberately silent: it
 * must never block accepting a suggestion or filling the draft.
 * @param payload - session/turn/candidate reference plus the signal.
 * @returns true only when the host confirmed the durable feedback write.
 */
export async function sendNextUpFeedback(payload: NextUpFeedbackPayload): Promise<boolean> {
  try {
    const response = await fetch(NEXTUP_FEEDBACK_ROUTE_PATH, {
      method: NEXTUP_ROUTE_METHOD,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!response.ok) return false
    const body: unknown = await response.json()
    return typeof body === 'object' && body !== null
      && (body as { status?: unknown }).status === 'recorded'
  } catch {
    return false
  }
}
