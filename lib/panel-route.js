/**
 * Browser-facing route behind the configuration panel.
 *
 * The panel reads the state of one session with `GET ?session=<id>` and writes
 * with `POST {op:"save", session:<id>}`. The route is registered on the
 * authenticated host connection, so only the owner's page reaches it.
 *
 * The two role switches belong to the session; model, effort, executable and
 * timeout are profile-wide. That split is why a save can touch two documents.
 * @module codex-supervisor/lib/panel-route
 */

/** Route path the client bundle calls. */
export const ROUTE_PATH = '/api/codex-supervisor/state'

/** Fields that belong to one session rather than the whole profile. */
export const SESSION_FIELDS = ['supervise', 'audit']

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
 * @param {{current: () => object, save: (patch: unknown) => Promise<object>}} options.store - profile-wide settings.
 * @param {object} [options.sessions] - per-session role store; when absent the switches are global.
 * @param {(settings: object) => Promise<object>} options.detect - detected Codex facts for the panel.
 * @returns {(request: Request) => Promise<Response>} the fetch handler.
 */
export function createPanelRoute(options) {
  /**
   * State for one session plus the facts the form renders beside it.
   * @param {string} sessionId - session whose switches are shown, or empty for the default.
   * @returns {Promise<object>} the panel payload.
   */
  async function state(sessionId) {
    const defaults = options.store.current()
    // Reading a conversation gives it its pair, so a later default edit cannot
    // move it even though the panel only ever looked at it.
    if (options.sessions !== undefined && sessionId !== '') {
      await options.sessions.ensure(sessionId, defaults)
    }
    const settings = options.sessions === undefined
      ? defaults
      : options.sessions.resolve(sessionId, defaults)
    return {
      ok: true,
      session: sessionId === '' ? null : sessionId,
      settings,
      defaults,
      detected: await options.detect(settings),
    }
  }

  /**
   * Split a patch into the session part and the profile part.
   * @param {object} patch - submitted fields.
   * @returns {{roles: object, shared: object}} the two halves.
   */
  function split(patch) {
    const roles = {}
    const shared = { ...patch }
    for (const key of SESSION_FIELDS) {
      if (key in shared) {
        roles[key] = shared[key]
        delete shared[key]
      }
    }
    return { roles, shared }
  }

  return async function handlePanelRequest(request) {
    try {
      // A relative URL is still a valid request; an unparseable one just means
      // no session was named.
      let requested = ''
      try {
        requested = new URL(request.url).searchParams.get('session') ?? ''
      } catch {
        requested = ''
      }
      if (request.method === 'GET' || request.method === 'HEAD') return json(await state(requested))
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
      if (body.op !== 'save' && body.op !== 'roles') {
        return json({ ok: false, code: 'UNKNOWN_OP', message: `unknown settings operation "${String(body.op)}"` }, 400)
      }
      const sessionId = typeof body.session === 'string' && body.session !== '' ? body.session : requested
      const { roles, shared } = split(body.patch ?? {})
      if (body.op === 'roles') {
        // A role write is its own operation. It reaches the session it names,
        // and nothing else: a flip in one conversation must not move another
        // conversation's switches or the default a future one starts from.
        if (Object.keys(roles).length === 0) {
          return json({ ok: false, code: 'BAD_REQUEST', message: 'a roles operation needs supervise or audit' }, 400)
        }
        if (options.sessions !== undefined && sessionId !== '') {
          await options.sessions.save(sessionId, roles, options.store.current())
        } else if (body.scope === 'default') {
          // Only a panel that says it is editing the default may do so. A
          // composer that lost its session id must not fall through to this.
          await options.store.save(roles)
        } else {
          return json({
            ok: false,
            code: 'SESSION_REQUIRED',
            message: 'this panel is not attached to a conversation, so it cannot change that conversation\'s switches',
          }, 400)
        }
      }
      if (body.op === 'save') {
        // A shared-setting save carries no authority over the switches, so a
        // stale form cannot replay an old role value over a newer flip.
        if (Object.keys(shared).length > 0) await options.store.save(shared)
      }
      return json(await state(sessionId))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json({ ok: false, code: 'INTERNAL', message }, 500)
    }
  }
}
