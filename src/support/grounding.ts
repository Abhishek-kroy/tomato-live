// Output check: an AI answer is used only if it is grounded in the real order data.
// The prompt asks the model to stick to tool results; this enforces it in code, so a model
// that invents or mixes up a status can never reach the customer (the template answer is used instead).
import type { Status } from '../orders/stateMachine.js';

/** Words that claim an order is in a status. */
const CLAIMS: Record<Status, RegExp> = {
  PLACED: /\bplaced\b|waiting for the restaurant/i,
  ACCEPTED: /\baccepted\b|being prepared|preparing/i,
  READY: /\bready\b/i,
  PICKED_UP: /picked[ _]up|on (its|the) way|out for delivery/i,
  DELIVERED: /\bdelivered\b/i,
  CANCELLED: /\bcancel(l)?ed\b/i,
};

/** Words that tell the customer we have lost contact with the rider. */
const RIDER_UNREACHABLE = /offline|lost (contact|touch)|not (been )?(heard|reachable|responding)|can(no|['’])t (reach|contact|see)|unable to (reach|contact)|no (recent )?(update|location|signal|contact)|unreachable|stopped (sharing|sending|updating)/i;

/** Only clear claims of a lost rider: "no location available" on a closed order is not one. */
const LOST_RIDER_CLAIM = /lost (contact|touch)|\boffline\b|unreachable|can(no|['’])t (reach|contact)|unable to (reach|contact)/i;

export type GroundingResult = { ok: true } | { ok: false; reason: string };

/**
 * Rules:
 *  1. the model called at least one tool (it read real data);
 *  2. the answer names the real status;
 *  3. it does not claim a terminal status (delivered / cancelled) the order is not in:
 *     those are the claims that would hurt a customer most if wrong;
 *  4. no clock times: tools give minutes, and a clock time would be in the server's time zone, not the customer's;
 *  5. if the rider can't be reached (delay reason RIDER_OFFLINE), the answer says so instead of promising a time.
 */
export function checkGrounding(answer: string, status: Status, toolCalls: string[], delayReason?: string): GroundingResult {
  if (!toolCalls.length) return { ok: false, reason: 'no tool call' };
  // "not ready yet" does not state READY: drop negated clauses before looking for the real status.
  const stated = answer.replace(/(\b(not|never)\b|n['’]t\b)[^.,;!?]*/gi, '');
  if (!CLAIMS[status].test(stated)) return { ok: false, reason: `does not state the real status ${status}` };
  if (/\b\d{1,2}:\d{2}\b/.test(answer)) return { ok: false, reason: 'gives a clock time' };
  if (delayReason === 'RIDER_OFFLINE' && !RIDER_UNREACHABLE.test(answer)) return { ok: false, reason: 'does not say the rider cannot be reached' };
  // And the other way round: claiming a lost rider when the data does not say so is an invented claim.
  if (delayReason !== undefined && delayReason !== 'RIDER_OFFLINE' && LOST_RIDER_CLAIM.test(answer)) return { ok: false, reason: 'claims the rider cannot be reached' };
  // "not delivered yet", "will be delivered", "won't be delivered" are not claims: drop those clauses first.
  // n't has no word boundary before it ("won't", "isn’t"), and models also use the curly apostrophe.
  const claims = answer.replace(/(\b(not|never|yet to|will|once|until|before|after|when|soon)\b|n['’]t\b)[^.,;!?]*/gi, '');
  for (const terminal of ['DELIVERED', 'CANCELLED'] as const) {
    if (terminal !== status && CLAIMS[terminal].test(claims)) return { ok: false, reason: `claims ${terminal} but status is ${status}` };
  }
  return { ok: true };
}
