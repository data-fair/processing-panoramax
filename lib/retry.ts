import type { LogFunctions } from '@data-fair/lib-common-types/processings.js'

const RETRIES = 3
const DELAY_MS = process.env.NODE_ENV === 'test' ? 10 : 10000

// Transport-level failures that a retry can recover from. Only used for idempotent writes.
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'ERR_BAD_RESPONSE', 'ERR_NETWORK'])

const isTransient = (err: any): boolean => {
  const status = err?.status ?? err?.response?.status
  if (typeof status === 'number' && status >= 500 && status < 600) return true
  return typeof err?.code === 'string' && TRANSIENT_CODES.has(err.code)
}

/**
 * Run a write call (POST/PATCH), which the worker never retries: retry on HTTP 429, and also on
 * 5xx / network errors when `transient` is set (idempotent calls only, a retry after the server
 * applied a non-idempotent request would duplicate it). `fn` is a thunk so the request (and its
 * body stream) is rebuilt on each attempt.
 */
export const withRetry = async <T>(fn: () => Promise<T>, log: Pick<LogFunctions, 'warning'>, source: string, transient = false): Promise<T> => {
  let attempt = 0
  while (true) {
    try {
      return await fn()
    } catch (err: any) {
      const status = err?.status ?? err?.response?.status
      if (!(status === 429 || (transient && isTransient(err))) || attempt >= RETRIES) throw err
      attempt++
      const reason = status === 429 ? `429 reçu de ${source}` : `erreur réseau vers ${source}`
      await log.warning(`${reason} — pause ${DELAY_MS / 1000}s avant nouvelle tentative (${attempt}/${RETRIES})`)
      await new Promise(resolve => setTimeout(resolve, DELAY_MS))
    }
  }
}
