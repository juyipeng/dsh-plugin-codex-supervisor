/**
 * Browser-facing route behind the configuration panel.
 *
 * The panel reads the current settings and the detected Codex facts with `GET`,
 * and writes with `POST {op:"save"}`. The route is registered on the
 * authenticated host connection, so only the owner's page reaches it.
 * @module codex-supervisor/lib/panel-route
 */

/** Route path the client bundle calls. */
export const ROUTE_PATH = '/api/codex-supervisor/state'

/** Largest accepted request body, in bytes. */
const MAX_BODY = 64 * 1024

/**
 * Build a JSON response.
 * @param {unknown} value - response body.
 * @param {number} [status] - HTTP status.
 * @returns {Response} the response.
 */
function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Build the route handler.
 * @param {object} options - route dependencies.
 * @param {{current: () => object, save: (patch: unknown) => Promise<object>}} options.store - settings store.
 * @param {(settings: object) => Promise<object>} options.detect - detected Codex facts for the panel.
 * @returns {(request: Request) => Promise<Response>} the fetch handler.
 */
export function createPanelRoute(options) {
  /**
   * Current settings plus the facts the form renders beside them.
   * @returns {Promise<object>} the panel payload.
   */
  async function state() {
    const settings = options.store.current()
    return { ok: true, settings, detected: await options.detect(settings) }
  }

  return async function handlePanelRequest(request) {
    try {
      if (request.method === 'GET' || request.method === 'HEAD') return json(await state())
      if (request.method !== 'POST') {
        return json({ ok: false, code: 'METHOD_NOT_ALLOWED', message: 'the Codex advisor route accepts GET and POST' }, 405)
      }
      const text = await request.text()
      if (text.length > MAX_BODY) {
        return json({ ok: false, code: 'BODY_TOO_LARGE', message: 'settings request body is too large' }, 413)
      }
      let body
      try {
        body = text.trim() === '' ? {} : JSON.parse(text)
      } catch {
        return json({ ok: false, code: 'BAD_REQUEST', message: 'settings request body is not valid JSON' }, 400)
      }
      if (body === null || typeof body !== 'object') {
        return json({ ok: false, code: 'BAD_REQUEST', message: 'settings request must be an object' }, 400)
      }
      if (body.op === 'save') {
        await options.store.save(body.patch)
        return json(await state())
      }
      return json({ ok: false, code: 'UNKNOWN_OP', message: `unknown settings operation "${String(body.op)}"` }, 400)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json({ ok: false, code: 'INTERNAL', message }, 500)
    }
  }
}
