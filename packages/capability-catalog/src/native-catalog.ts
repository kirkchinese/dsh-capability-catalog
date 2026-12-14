/**
 * The Harness's own session skill catalog message.
 *
 * DSH's `skill` tool plugin appends an `<available_skills>` user message from `agent/pre-step`:
 * every model-invocable skill with a description of up to 500 characters. Before DSH 0.3 a scoped
 * same-name `skill` tool also stopped that message; from 0.3.0-alpha.1 the message is appended
 * whether or not the tool is shadowed, so the takeover removes it itself.
 * @module
 */

/** `source.kind` of the Harness's skill catalog message (`/name` invocations use another kind). */
export const NATIVE_CATALOG_KIND = 'skill-catalog'

/**
 * Drop the Harness skill catalog message from an `agent/pre-step` decision.
 * @param decision - the decision returned by the rest of the waterfall.
 * @returns the same decision when it carries no such message, otherwise a copy without it.
 */
export function withoutNativeCatalog<T>(decision: T): T {
  if (typeof decision !== 'object' || decision === null) return decision
  const messages = (decision as { messages?: unknown }).messages
  if (!Array.isArray(messages)) return decision
  const kept = messages.filter((message) => !isNativeCatalog(message))
  return kept.length === messages.length ? decision : { ...decision, messages: kept }
}

function isNativeCatalog(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false
  const source = (message as { source?: { kind?: unknown } }).source
  return typeof source === 'object' && source !== null && source.kind === NATIVE_CATALOG_KIND
}
