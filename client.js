/**
 * Browser half of the Codex advisor.
 *
 * Two seats, one form:
 * - a compact chip in the composer toolbar (`conversation.input.left`, the seat
 *   the mindmap plugin uses) that opens the settings as a popover anchored to
 *   itself, so the controls sit next to the input box;
 * - the plugin's page and row page in Settings > Plugins, which render the same
 *   form inline for discoverability.
 *
 * State lives on the Host: this module stages edits locally and writes them with
 * one authenticated `POST`.
 * @module dsh-plugin-codex-supervisor/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-codex-supervisor',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace of this plugin's UI strings. */
    const NS = 'codexAdvisor'

    /** Host route behind the form. */
    const ROUTE = '/api/codex-supervisor/state'

    /** Bundle package name, as the slot keys require it. */
    const PACKAGE = 'dsh-plugin-codex-supervisor'

    /** Row id this form configures. */
    const ROW_ID = 'codex-supervisor'

    const EN = {
      'loading': 'Loading…',
      'chip.label': 'Codex Supervisor',
      'chip.title': 'Codex Supervisor: {state}',
      'state.on': 'on',
      'state.off': 'off',
      'state.pending': 'loading…',
      'state.failed': 'could not reach the host — click to retry',
      'timeout.invalid': 'Enter a whole number of seconds between 5 and 1800.',
      'scope.session': 'The two switches below belong to this conversation.',
      'scope.missing': 'This page is not attached to a conversation, so it cannot change that conversation\'s switches. Open the chip beside the input box instead.',
      'scope.default': 'No conversation identified: these switches become the default for new ones.',
      'intro': 'Codex reviews this work in two independent roles. The two switches belong to this conversation; model, effort and timeout apply to every session.',
      'supervise.label': 'Supervisor',
      'supervise.hint': 'Sets the standard from the user\'s request before work, and gives directives instead of advice.',
      'audit.label': 'Auditor',
      'audit.hint': 'Checks finished work before dsh reports it done.',
      'both.off': 'Both roles are off: the plugin adds no tools and no guidance.',
      'model.label': 'Model',
      'model.inherit': 'Follow Codex configuration ({model})',
      'effort.label': 'Reasoning effort',
      'effort.inherit': 'Follow Codex configuration ({effort})',
      'effort.missing': 'Codex default',
      'advanced': 'Advanced',
      'executable.label': 'Codex executable',
      'executable.placeholder': 'Detect on PATH',
      'executable.hint': 'Leave empty unless detection fails.',
      'timeout.label': 'Timeout (seconds)',
      'saved': 'Saved',
      'error': 'Could not save',
      'detected': 'Executable: {path}',
      'detectedMissing': 'Executable: not found — {error}',
      'settingsFile': 'Stored at {file}',
      'summary.on': '{roles} · {model} · {effort}',
      'summary.off': 'Off',
    }

    const ZH = {
      'loading': '加载中…',
      'chip.label': 'Codex Supervisor',
      'chip.title': 'Codex Supervisor: {state}',
      'state.on': '已开启',
      'state.off': '已关闭',
      'state.pending': '读取中…',
      'state.failed': '无法连接宿主，点击重试',
      'timeout.invalid': '请输入 5 到 1800 之间的整数秒。',
      'scope.session': '下面两个开关只属于当前会话。',
      'scope.missing': '这个面板没有关联到会话，无法修改该会话的开关；请在输入框旁的按钮里改。',
      'scope.default': '未识别到当前会话：这两个开关会作为新会话的默认值。',
      'intro': 'Codex 以两个互相独立的角色审查这项工作。两个开关属于当前会话，模型、推理强度和超时对所有会话生效。',
      'supervise.label': '监督者（老师）',
      'supervise.hint': '先按用户的原始需求定标准，给的是指令而不是建议。',
      'audit.label': '审计员',
      'audit.hint': '在 dsh 汇报完成之前检查成果。',
      'both.off': '两个角色都关闭：插件不提供工具，也不占提示词。',
      'model.label': '模型',
      'model.inherit': '跟随 Codex 配置（{model}）',
      'effort.label': '推理强度',
      'effort.inherit': '跟随 Codex 配置（{effort}）',
      'effort.missing': 'Codex 默认',
      'advanced': '高级',
      'executable.label': 'Codex 可执行文件',
      'executable.placeholder': '自动在 PATH 中查找',
      'executable.hint': '自动检测失败时才需要填写。',
      'timeout.label': '超时（秒）',
      'saved': '已保存',
      'error': '保存失败',
      'detected': '可执行文件：{path}',
      'detectedMissing': '可执行文件：未找到 — {error}',
      'settingsFile': '保存在 {file}',
      'summary.on': '{roles} · {model} · {effort}',
      'summary.off': '已关闭',
    }

    const CSS = `
.cxa-root{display:flex;flex-direction:column;gap:10px;max-width:640px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}
.cxa-intro{margin:0;color:var(--dsw-alias-label-tertiary)}
.cxa-field{display:flex;flex-direction:column;gap:2px}
.cxa-row{display:flex;align-items:center;justify-content:space-between;gap:16px}
.cxa-label{color:var(--dsw-alias-label-primary)}
.cxa-select,.cxa-input{min-width:240px;height:28px;box-sizing:border-box;border-radius:var(--dsw-radius-sm);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-input-major);color:var(--dsw-alias-label-primary);padding:0 8px;font:inherit;font-size:13px}
.cxa-input.cxa-narrow{min-width:110px;width:110px}
.cxa-switch{width:38px;height:22px;flex:none;border-radius:999px;border:none;cursor:pointer;position:relative;background:var(--dsw-alias-interactive-bg-hover);transition:background .15s}
.cxa-switch[aria-checked="true"]{background:var(--dsw-alias-button-info-fill)}
.cxa-knob{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .15s}
.cxa-switch[aria-checked="true"] .cxa-knob{left:19px}
.cxa-hint{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px}
.cxa-advanced{border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px;display:flex;flex-direction:column;gap:10px}
.cxa-advanced>summary{cursor:pointer;color:var(--dsw-alias-label-secondary);list-style:none}
.cxa-advanced>summary::-webkit-details-marker{display:none}
.cxa-advanced>summary::before{content:"▸ ";color:var(--dsw-alias-label-tertiary)}
.cxa-advanced[open]>summary::before{content:"▾ "}
.cxa-status{color:var(--dsw-alias-label-tertiary)}
.cxa-error{color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary))}
.cxa-meta{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;word-break:break-all}
.cxa-chip{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 6px 0 8px;border:1px solid transparent;border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:13px;font-weight:500;white-space:nowrap;transition:background .12s,color .12s}
.cxa-chip:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.cxa-chip[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.cxa-chip[data-on="false"]{color:var(--dsw-alias-label-tertiary)}
.cxa-chip[data-pending="true"]{color:var(--dsw-alias-label-tertiary);opacity:.6;cursor:progress}
.cxa-chip[data-failed="true"]{color:var(--dsw-alias-label-tertiary);text-decoration:underline dotted}
.cxa-chip-chevron{display:grid;place-items:center;flex:none;color:var(--dsw-alias-label-tertiary);transition:transform .12s}
.cxa-chip[aria-expanded="true"] .cxa-chip-chevron{transform:rotate(180deg)}
.cxa-pop{position:fixed;z-index:1200;box-sizing:border-box;width:min(340px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow:auto;padding:12px;border-radius:var(--dsw-radius-lg);border:1px solid var(--dsw-alias-border-l1);background-color:var(--dsw-specific-input-major);background-image:linear-gradient(var(--dsw-specific-menu),var(--dsw-specific-menu));box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;left:anchor(left);bottom:calc(anchor(top) + 8px)}
@supports not (position-anchor: --x){.cxa-pop{left:12px;bottom:80px}}
.cxa-pophead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;color:var(--dsw-alias-label-primary);font-weight:500}
.cxa-pop .cxa-select,.cxa-pop .cxa-input{min-width:0;width:100%}
.cxa-pop .cxa-row{gap:10px}
`

    /** Fallback dictionary for a translator that is missing this namespace. */
    const LOCAL = (() => {
      const language = typeof navigator !== 'undefined' && typeof navigator.language === 'string'
        ? navigator.language.toLowerCase()
        : 'en'
      return language.startsWith('zh') ? ZH : EN
    })()

    /**
     * Build the translator for one seat.
     * @param {Function|undefined} provided - the slot's bound translator.
     * @returns {(key: string, vars?: object) => string} translator.
     */
    function translator(provided) {
      return (key, vars) => {
        let text = typeof provided === 'function' ? provided(key) : key
        if (typeof text !== 'string' || text === key) text = LOCAL[key] ?? EN[key] ?? key
        if (vars === undefined) return text
        return Object.keys(vars).reduce((out, name) => out.replaceAll(`{${name}}`, String(vars[name])), text)
      }
    }

    /**
     * Call the Host route.
     * @param {'GET'|'POST'} method - HTTP method.
     * @param {object} [body] - JSON body.
     * @returns {Promise<object>} the accepted payload.
     */
    async function rpc(method, body, sessionId) {
      const query = typeof sessionId === 'string' && sessionId !== '' ? `?session=${encodeURIComponent(sessionId)}` : ''
      let response
      try {
        response = await fetch(`${ROUTE}${query}`, {
          method,
          ...body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        })
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error))
      }
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (data === null || typeof data !== 'object') throw new Error(`unexpected response (${response.status})`)
      if (data.ok !== true) throw new Error(String(data.message ?? data.code ?? `request failed (${response.status})`))
      return data
    }

    /**
     * Reasoning levels to offer for the chosen model.
     * @param {Array<object>} models - detected models.
     * @param {string} selected - selected model, or empty to follow Codex.
     * @param {string} inherited - Codex's configured model.
     * @returns {string[]} effort identifiers.
     */
    function effortsFor(models, selected, inherited) {
      const wanted = selected !== '' ? selected : inherited
      const model = models.find(entry => entry.slug === wanted)
      if (model !== undefined && model.efforts.length > 0) return model.efforts
      const union = []
      for (const entry of models) for (const effort of entry.efforts) if (!union.includes(effort)) union.push(effort)
      return union.length > 0 ? union : ['low', 'medium', 'high']
    }

    /**
     * One on/off switch.
     * @param {boolean} checked - current state.
     * @param {() => void} onToggle - click handler.
     * @param {string} label - accessible label.
     * @returns {object} React element.
     */
    function toggle(checked, onToggle, label) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked === true,
        'aria-label': label,
        className: 'cxa-switch',
        onClick: onToggle,
      }, h('span', { className: 'cxa-knob' }))
    }

    /**
     * Ordered writes shared by every mounted view.
     *
     * A write belongs to the conversation it was made in, not to the component
     * that queued it: switching conversations must not drop a click the user
     * already made. One queue drains them in order and hands each result back to
     * whichever view is showing that conversation, if any.
     */
    const writer = (() => {
      const queue = []
      // One key per conversation, plus one for the profile defaults, and every
      // mounted view that shows that key is told the result.
      const listeners = new Map()
      let draining = false
      const keyOf = sessionId => (typeof sessionId === 'string' && sessionId !== '' ? sessionId : '')
      const notify = (sessionId, message) => {
        const handlers = listeners.get(keyOf(sessionId))
        if (handlers === undefined) return
        for (const handler of [...handlers]) handler(message)
      }
      const drain = async () => {
        if (draining) return
        draining = true
        try {
          while (queue.length > 0) {
            const operation = queue.shift()
            try {
              const next = await rpc('POST', operation.body, operation.sessionId)
              notify(operation.sessionId, { kind: 'ok', operation, next })
            } catch (error) {
              notify(operation.sessionId, {
                kind: 'error',
                operation,
                message: error instanceof Error ? error.message : String(error),
              })
            }
          }
        } finally {
          draining = false
        }
      }
      return {
        /**
         * Hear the results for one conversation, or for the profile defaults.
         * @param {string|undefined} sessionId - the conversation.
         * @param {(message: object) => void} handler - receives each result.
         * @returns {() => void} unsubscribe.
         */
        listen(sessionId, handler) {
          const key = keyOf(sessionId)
          const handlers = listeners.get(key) ?? new Set()
          handlers.add(handler)
          listeners.set(key, handlers)
          return () => {
            handlers.delete(handler)
            if (handlers.size === 0) listeners.delete(key)
          }
        },
        /**
         * Queue one write.
         * @param {object} operation - session, body and the fields it carries.
         * @returns {void}
         */
        push(operation) {
          queue.push(operation)
          void drain()
        },
      }
    })()

    /**
     * Load the Host state and write each change as it is made.
     * @returns {object} accepted state, pending intent, write helpers and a notice.
     */
    function useCodexState(sessionId, scope = 'session') {
      const [state, setState] = React.useState(null)
      // What the user has asked for but the Host has not confirmed yet. The form
      // renders accepted settings with this on top, so a click shows at once even
      // while an earlier write is still in flight — and a click is never dropped.
      const [pending, setPending] = React.useState({})
      // Text being typed. It is not a change until it is committed on blur.
      const [text, setText] = React.useState({})
      // Fields whose last write was rejected, so the panel never claims a value
      // it does not have, and so an unrelated success cannot wipe the message.
      const [failed, setFailed] = React.useState({})
      const failedRef = React.useRef({})
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState({ kind: 'idle', text: '' })
      const [attempt, setAttempt] = React.useState(0)
      // Every load or save belongs to one generation. A response that arrives
      // after the view moved to another conversation is dropped instead of
      // painting this one with the other one's switches.
      const generation = React.useRef(0)

      /**
       * Whether a response still belongs to the view on screen.
       * @param {number} mine - generation captured when the request started.
       * @param {object} next - the payload that came back.
       * @returns {boolean} true when this response is current.
       */
      const current = (mine, next) => generation.current === mine
        && (next?.session ?? null) === (sessionId ?? null)

      React.useEffect(() => {
        let live = true
        generation.current += 1
        const mine = generation.current
        // A different conversation has different switches, so this starts over
        // instead of showing the previous session's answer.
        setState(null)
        setPending({})
        setText({})
        rpc('GET', undefined, sessionId).then(next => {
          if (!live || !current(mine, next)) return
          setState(next)
        }).catch(error => {
          if (!live || generation.current !== mine) return
          setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        })
        return () => { live = false }
      }, [sessionId, attempt])

      const retry = () => {
        // Retrying is a new attempt, so it must look pending again, not failed.
        setNotice({ kind: 'idle', text: '' })
        setAttempt(value => value + 1)
      }

      // The payload may still belong to the conversation we just left, so a
      // mismatch counts as "not loaded" rather than as this conversation's state.
      const ready = state !== null && (state.session ?? null) === (sessionId ?? null)
      const settings = ready ? { ...state.settings, ...pending } : null

      /** Results for this view, including ones queued before we mounted. */
      React.useEffect(() => {
        return writer.listen(sessionId, message => {
          setBusy(false)
          if (message.kind === 'ok') {
            if ((message.next?.session ?? null) !== (sessionId ?? null)) return
            setState(message.next)
            // Drop only the fields this write acknowledged, and only when they
            // were not changed again while it was in flight.
            setPending(previous => {
              const copy = { ...previous }
              for (const [key, value] of Object.entries(message.operation.fields)) {
                if (copy[key] === value) delete copy[key]
              }
              return copy
            })
            const remaining = { ...failedRef.current }
            for (const key of Object.keys(message.operation.fields)) delete remaining[key]
            failedRef.current = remaining
            setFailed(remaining)
            const first = Object.keys(remaining)[0]
            setNotice(first === undefined
              ? { kind: 'saved', text: 'saved' }
              : { kind: 'error', text: remaining[first] })
            return
          }
          // A rejected write must not keep looking saved: put the accepted value
          // back, remember why, and keep saying so until that field is fixed.
          setPending(previous => {
            const copy = { ...previous }
            for (const key of Object.keys(message.operation.fields)) delete copy[key]
            return copy
          })
          const failedNow = { ...failedRef.current }
          for (const key of Object.keys(message.operation.fields)) failedNow[key] = message.message
          failedRef.current = failedNow
          setFailed(failedNow)
          setNotice({ kind: 'error', text: message.message })
        })
      }, [sessionId])

      /**
       * Commit the text fields on the way out of the panel.
       *
       * Closing the popover must not silently discard a typed edit, and must not
       * write a value the field would reject either.
       * @returns {boolean} false when a field holds an invalid value.
       */
      const commitText = () => {
        if (!ready) return true
        const changes = {}
        if (text.executable !== undefined) {
          const value = text.executable.trim()
          if (value !== settings.executable) changes.executable = value
        }
        if (text.timeout !== undefined) {
          const raw = String(text.timeout).trim()
          const seconds = Number(raw)
          if (raw === '' || !Number.isInteger(seconds) || seconds < 5 || seconds > 1800) return false
          if (seconds * 1000 !== settings.timeoutMs) changes.timeoutMs = seconds * 1000
        }
        setText({})
        commit('save', changes)
        return true
      }

      /**
       * Record an intent and write it.
       * @param {'roles'|'save'} kind - which operation the route should run.
       * @param {object} fields - the fields to write.
       * @returns {void}
       */
      const commit = (kind, fields) => {
        if (!ready || Object.keys(fields).length === 0) return
        setPending(previous => ({ ...previous, ...fields }))
        // Retrying a field clears its failure until the retry answers.
        const remaining = { ...failedRef.current }
        for (const key of Object.keys(fields)) delete remaining[key]
        failedRef.current = remaining
        setFailed(remaining)
        setBusy(true)
        writer.push({
          sessionId,
          fields,
          body: kind === 'roles'
            ? { op: 'roles', session: sessionId, scope, patch: fields }
            : { op: 'save', session: sessionId, patch: fields },
        })
      }

      return {
        state,
        ready,
        settings,
        text,
        setText,
        busy,
        notice,
        retry,
        report: message => setNotice({ kind: 'error', text: message }),
        setRoles: fields => commit('roles', fields),
        commitShared: fields => commit('save', fields),
        commitText,
      }
    }

    /**
     * Build the form body shared by every seat.
     * @param {object} options - render inputs.
     * @returns {object} a fragment of form rows.
     */
    function formFields(options) {
      const { t, settings, detected, models, patch, onRole, onCommit, text, setText, onInvalid } = options
      const inheritedModel = typeof detected.model === 'string' && detected.model !== '' ? detected.model : 'Codex'
      const inheritedEffort = typeof detected.effort === 'string' && detected.effort !== '' ? detected.effort : t('effort.missing')
      const efforts = effortsFor(models, settings.model, detected.model ?? '')

      return h(React.Fragment, null,
        h('div', { className: 'cxa-row' },
          h('span', { className: 'cxa-label' }, t('supervise.label')),
          toggle(settings.supervise, () => onRole({ supervise: !settings.supervise }), t('supervise.label'))),
        h('p', { className: 'cxa-hint' }, t('supervise.hint')),

        h('div', { className: 'cxa-row' },
          h('span', { className: 'cxa-label' }, t('audit.label')),
          toggle(settings.audit, () => onRole({ audit: !settings.audit }), t('audit.label'))),
        h('p', { className: 'cxa-hint' }, t('audit.hint')),
        settings.supervise || settings.audit ? null : h('p', { className: 'cxa-hint' }, t('both.off')),

        h('div', { className: 'cxa-field' },
          h('div', { className: 'cxa-row' }, h('span', { className: 'cxa-label' }, t('model.label')),
            h('select', {
              className: 'cxa-select',
              value: settings.model,
              onChange: event => {
                const model = event.target.value
                // An effort the new model does not accept would silently fall back
                // on the Host; clear it here so the form cannot show a dead choice.
                const compatible = settings.reasoningEffort === ''
                  || effortsFor(models, model, detected.model ?? '').includes(settings.reasoningEffort)
                onCommit(compatible ? { model } : { model, reasoningEffort: '' })
              },
            },
            h('option', { value: '' }, t('model.inherit', { model: inheritedModel })),
            models.map(model => h('option', { key: model.slug, value: model.slug }, model.displayName))))),

        h('div', { className: 'cxa-field' },
          h('div', { className: 'cxa-row' }, h('span', { className: 'cxa-label' }, t('effort.label')),
            h('select', {
              className: 'cxa-select',
              value: settings.reasoningEffort,
              onChange: event => onCommit({ reasoningEffort: event.target.value }),
            },
            h('option', { value: '' }, t('effort.inherit', { effort: inheritedEffort })),
            efforts.map(effort => h('option', { key: effort, value: effort }, effort))))),

        h('details', { className: 'cxa-advanced' },
          h('summary', null, t('advanced')),
          h('div', { className: 'cxa-field' },
            h('div', { className: 'cxa-row' }, h('span', { className: 'cxa-label' }, t('executable.label')),
              h('input', {
                className: 'cxa-input',
                type: 'text',
                value: text?.executable ?? settings.executable,
                placeholder: t('executable.placeholder'),
                onChange: event => setText(previous => ({ ...previous, executable: event.target.value })),
                onBlur: event => {
                  const value = event.target.value.trim()
                  setText(previous => {
                    const next = { ...previous }
                    delete next.executable
                    return next
                  })
                  if (value !== settings.executable) onCommit({ executable: value })
                },
              })),
            h('p', { className: 'cxa-hint' }, t('executable.hint'))),
          h('div', { className: 'cxa-row' },
            h('span', { className: 'cxa-label' }, t('timeout.label')),
            h('input', {
              className: 'cxa-input cxa-narrow',
              type: 'number',
              min: 5,
              max: 1800,
              value: text?.timeout ?? String(Math.round(settings.timeoutMs / 1000)),
              onChange: event => setText(previous => ({ ...previous, timeout: event.target.value })),
              onBlur: event => {
                const raw = event.target.value.trim()
                const seconds = Number(raw)
                const valid = raw !== '' && Number.isInteger(seconds) && seconds >= 5 && seconds <= 1800
                if (!valid) {
                  // Keep the typed text so it can be corrected; do not store a
                  // value the Host would clamp into something the user never saw.
                  onInvalid(t('timeout.invalid'))
                  return
                }
                setText(previous => {
                  const next = { ...previous }
                  delete next.timeout
                  return next
                })
                if (seconds * 1000 !== settings.timeoutMs) onCommit({ timeoutMs: seconds * 1000 })
              },
            })),
          ))
    }

    /**
     * The one line that reports whether the last change reached the Host.
     *
     * There is no Save button: every control writes itself, so a second button
     * would only ask the user to confirm what already happened.
     * @param {object} options - render inputs.
     * @returns {object|null} React element, or null when there is nothing to say.
     */
    function formStatus(options) {
      const { t, notice } = options
      const text = notice.kind === 'idle' ? '' : notice.kind === 'saved' ? t('saved') : `${t('error')}: ${notice.text}`
      if (text === '') return null
      return h('p', { className: notice.kind === 'error' ? 'cxa-meta cxa-error' : 'cxa-meta cxa-status' }, text)
    }

    /**
     * The configuration form rendered on the plugin's own pages.
     * @param {{t?: Function, view?: 'page'|'summary'}} props - slot props.
     * @returns {object} React element.
     */
    function SettingsCard(props) {
      const t = translator(props?.t)
      const view = props?.view ?? 'page'
      // The plugin page is not inside a conversation, so its switches edit the
      // default a new conversation starts from - explicitly, never by accident.
      const flow = useCodexState(undefined, 'default')

      if (flow.state === null) {
        const failed = flow.notice.kind === 'error'
        return h('div', { className: 'cxa-root' },
          h('style', null, CSS),
          h('p', { className: failed ? 'cxa-meta cxa-error' : 'cxa-meta' },
            failed ? `${t('error')}: ${flow.notice.text}` : t('loading')))
      }

      const settings = flow.settings
      const detected = flow.state.detected ?? {}
      const models = Array.isArray(detected.models) ? detected.models : []
      const inheritedModel = detected.model !== undefined && detected.model !== '' ? detected.model : 'Codex'
      const inheritedEffort = detected.effort !== undefined && detected.effort !== '' ? detected.effort : t('effort.missing')

      if (view === 'summary') {
        const roles = [settings.supervise ? t('supervise.label') : '', settings.audit ? t('audit.label') : ''].filter(Boolean).join(' + ')
        return h('span', { className: 'cxa-meta' }, roles === ''
          ? t('summary.off')
          : t('summary.on', { roles, model: settings.model !== '' ? settings.model : inheritedModel, effort: settings.reasoningEffort !== '' ? settings.reasoningEffort : inheritedEffort }))
      }

      const executable = detected.executable ?? {}

      return h('div', { className: 'cxa-root' },
        h('style', null, CSS),
        h('p', { className: 'cxa-intro' }, t('intro')),
        formFields({
          t,
          settings,
          detected,
          models,
          text: flow.text,
          setText: flow.setText,
          onRole: flow.setRoles,
          onCommit: flow.commitShared,
          onInvalid: flow.report,
        }),
        formStatus({
          t,
          notice: flow.notice.kind === 'saved' ? { kind: 'saved', text: '' } : flow.notice,
        }),
        h('p', { className: 'cxa-meta' },
          executable.path === undefined
            ? t('detectedMissing', { error: executable.error ?? '' })
            : t('detected', { path: executable.path })),
        h('p', { className: 'cxa-meta' }, t('settingsFile', { file: detected.settingsFile ?? '' })))
    }

    /**
     * The chip beside the input box and its settings popover.
     * @param {{t?: Function}} props - slot props.
     * @returns {object} React element.
     */
    function ComposerChip(props) {
      const t = translator(props?.t)
      // DSH passes the conversation id as a scoped render prop; it is what makes
      // these switches belong to one conversation.
      const sessionId = typeof props?.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined
      const flow = useCodexState(sessionId)
      // Until the host answers, the chip is neither on nor off: showing "off"
      // while the request is in flight is what made it look like the switches
      // turned themselves off.
      const pending = flow.state === null && flow.notice.kind !== 'error'
      const failed = flow.state === null && flow.notice.kind === 'error'
      const [open, setOpen] = React.useState(false)
      const anchorId = `--cxa-${React.useId().replaceAll(':', '')}`
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)

      // Leaving the panel keeps a typed edit: closing commits what is valid and
      // keeps the form open with its message when it is not.
      const close = () => {
        if (flow.commitText() === false) {
          flow.report(t('timeout.invalid'))
          return false
        }
        setOpen(false)
        return true
      }
      // The document listeners are registered once per opening, but they must act
      // on the draft as it is *now*, so they go through the latest close.
      const closeRef = React.useRef(close)
      closeRef.current = close

      React.useEffect(() => {
        if (!open) return undefined
        const onPointer = event => {
          if (rootRef.current?.contains(event.target) === true) return
          if (panelRef.current?.contains(event.target) === true) return
          closeRef.current()
        }
        const onKey = event => { if (event.key === 'Escape') closeRef.current() }
        document.addEventListener('pointerdown', onPointer, true)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('pointerdown', onPointer, true)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      const accepted = flow.ready ? flow.state.settings : null
      const settings = flow.settings ?? accepted
      // The chip reflects accepted settings, never a staged draft: it must not
      // look enabled because someone moved a switch they have not saved.
      const activeRoles = accepted === null
        ? ''
        : [accepted.supervise ? t('supervise.label') : '', accepted.audit ? t('audit.label') : ''].filter(Boolean).join(' + ')
      const enabled = activeRoles !== ''
      const detected = flow.state?.detected ?? {}
      const models = Array.isArray(detected.models) ? detected.models : []

      const chip = h('button', {
        type: 'button',
        className: 'cxa-chip',
        'data-on': enabled === true,
        'data-pending': pending === true,
        'data-failed': failed === true,
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
        disabled: pending,
        title: t('chip.title', {
          state: pending ? t('state.pending') : failed ? t('state.failed') : enabled ? activeRoles : t('state.off'),
        }),
        onClick: () => {
          if (open) {
            closeRef.current()
            return
          }
          if (failed) flow.retry()
          setOpen(true)
        },
      },
      h('span', null, t('chip.label')),
      h('span', { className: 'cxa-chip-chevron', 'aria-hidden': true },
        h('svg', { viewBox: '0 0 10 10', width: 10, height: 10, fill: 'none' },
          h('path', {
            d: 'M2 3.6l3 3 3-3',
            stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
          }))))

      if (!open) {
        return h('span', { ref: rootRef, style: { anchorName: anchorId, display: 'inline-flex' } }, h('style', null, CSS), chip)
      }

      return h('span', { ref: rootRef, style: { anchorName: anchorId, display: 'inline-flex' } },
        h('style', null, CSS),
        chip,
        h('div', {
          ref: panelRef,
          className: 'cxa-pop',
          style: { positionAnchor: anchorId },
          role: 'dialog',
          'aria-label': t('chip.label'),
        },
        h('div', { className: 'cxa-pophead' }, h('span', null, t('chip.label'))),
        h('p', { className: 'cxa-meta' }, sessionId === undefined ? t('scope.missing') : t('scope.session')),
        settings === null || sessionId === undefined
          ? h('p', { className: 'cxa-meta' }, t('loading'))
          : h(React.Fragment, null,
        formFields({
          t,
          settings,
          detected,
          models,
          text: flow.text,
          setText: flow.setText,
          onRole: flow.setRoles,
          onCommit: flow.commitShared,
          onInvalid: flow.report,
        }),
            formStatus({
              t,
              notice: flow.notice.kind === 'saved' ? { kind: 'saved', text: '' } : flow.notice,
            }))))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.inject(['locale'], localeCtx => {
          localeCtx.effect(
            () => localeCtx.locale.register(NS, { en: EN, zh: ZH }),
            'codex-supervisor: dictionaries',
          )
        })
        // The seat beside the input box, where the mindmap plugin puts its button.
        // The declaration callback takes no arguments; the session id arrives as
        // a scoped render prop, so the component itself reads it.
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'codex-supervisor',
          order: 62,
          locale: NS,
        }, ComposerChip))

        // The same form inline on the plugin's page and its row page.
        const offer = (name, key) => ctx.slots.inject(name, () => ctx.slots.register({
          name,
          key,
          locale: NS,
        }, SettingsCard))
        offer('plugins.bundle.config', PACKAGE)
        offer('plugins.row.config', `${PACKAGE}#${ROW_ID}`)
      },
    }
  },
})
