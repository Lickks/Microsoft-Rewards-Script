import * as U from '../util.js'

let rootEl
let context
let connections = []
let editing = null
let busy = false
let dragging = null
let armedRemove = null // two-step remove, same pattern as the accounts page
let armedAt = null
let refreshSequence = 0

const STATUS_LABELS = {
    connected: '已连接',
    disabled: '已停用',
    unreachable: '无法连接',
    authentication: '认证失败',
    connecting: '正在连接…',
    unavailable: '不可用'
}

function formTemplate(edited) {
    const nameHidden = Boolean(edited?.nameRedacted)
    const urlHidden = Boolean(edited?.apiUrlRedacted)
    const hasToken = Boolean(edited?.hasToken)
    return `
    <form id="connection-form" class="connection-form form" aria-labelledby="connection-form-heading">
      <h3 id="connection-form-heading" class="connection-form-title">${edited ? `编辑 ${U.escapeHtml(edited.name)}` : '添加服务器'}</h3>
      <div class="field-grid">
        <label class="field field-item">
          <span>名称</span>
          <input class="input" name="name" ${nameHidden ? '' : 'required'} maxlength="120" autocomplete="off"
            placeholder="${nameHidden ? '已隐藏，留空保留现有值' : 'alpha'}"
            value="${U.escapeAttr(nameHidden ? '' : edited?.name || '')}">
        </label>
        <label class="field field-item">
          <span>控制 API 地址</span>
          <input class="input" name="apiUrl" type="url" inputmode="url" ${urlHidden ? '' : 'required'} maxlength="2048"
            autocomplete="off" autocapitalize="off" spellcheck="false"
            placeholder="${urlHidden ? '已隐藏，留空保留现有值' : 'http://server:3010'}"
            value="${U.escapeAttr(urlHidden ? '' : edited?.apiUrl || '')}">
        </label>
        <div class="field field-item field-wide">
          <label for="connection-token">控制 API 令牌<span class="field-hint">（可选）</span></label>
          <div class="input-group">
            <input class="input input--mono" id="connection-token" name="apiToken" type="password" maxlength="4096"
              autocomplete="new-password" autocapitalize="off" spellcheck="false" aria-describedby="connection-token-hint"
              placeholder="${hasToken ? '已保存令牌，留空保留' : '粘贴令牌'}">
            <button type="button" class="btn" data-action="toggle-token" aria-controls="connection-token" aria-pressed="false">显示</button>
          </div>
          <span id="connection-token-hint" class="field-hint">${
              hasToken ? '已保存令牌。更改地址时，请重新输入或清除令牌。' : '令牌保存在面板中，保存后会隐藏。'
          }</span>
        </div>
      </div>
      ${nameHidden || urlHidden ? '<p class="hint">包含已保存令牌的字段已隐藏，留空即可保留现有值。</p>' : ''}
      ${hasToken ? '<label class="check check--row"><input type="checkbox" name="clearToken"><span>清除已保存的令牌</span></label>' : ''}
      <div id="connection-message" class="notice" role="status" hidden></div>
      <div class="form-actions">
        <button type="submit" class="btn btn-primary">${edited ? '保存更改' : '添加服务器'}</button>
        <button type="button" class="btn" data-action="test-form">测试连接</button>
        <button type="button" class="btn" data-action="cancel">取消</button>
      </div>
    </form>`
}

function render() {
    const edited = connections.find(connection => connection.id === editing)
    const formOpen = editing !== null
    rootEl.innerHTML = `
    <section class="panel" aria-labelledby="connections-heading">
      <div class="panel-head">
        <h2 id="connections-heading">连接管理</h2>
        <button type="button" class="btn btn-primary" data-action="add" ${formOpen ? 'disabled' : ''}>添加服务器</button>
      </div>
      <div class="connections-intro">
        <p class="hint">每台服务器都有独立的账号、历史记录、定时任务和运行控制。</p>
        ${connections.length > 1 ? '<p class="hint" id="connection-reorder-help">拖动手柄可调整服务器顺序，也可以聚焦手柄后按方向键。</p>' : ''}
      </div>
      ${formOpen ? formTemplate(edited) : '<div id="connection-message" class="notice" role="status" hidden></div>'}
      <div class="connection-list">
        ${
            connections.length
                ? connections
                      .map(
                          connection => `
          <article class="connection-row" data-connection-id="${U.escapeAttr(connection.id)}">
            <button type="button" class="connection-grab" data-grab="${U.escapeAttr(connection.id)}"
              aria-label="调整顺序：${U.escapeAttr(connection.name)}" ${connections.length > 1 ? 'aria-describedby="connection-reorder-help"' : ''}
              title="拖动或使用方向键调整顺序" ${connections.length < 2 || formOpen ? 'disabled' : ''}>
              <i class="ph ph-dots-nine" aria-hidden="true"></i>
            </button>
            <div class="connection-info">
              <div class="connection-title">
                <h3>${U.escapeHtml(connection.name)}</h3>
                <span class="pill ${connection.status === 'connected' ? 'pill-success' : connection.status === 'disabled' ? 'pill-idle' : 'pill-warn'}">${U.escapeHtml(Object.hasOwn(STATUS_LABELS, connection.status) ? STATUS_LABELS[connection.status] : connection.status)}</span>
              </div>
              <span class="connection-meta">${U.escapeHtml(connection.apiUrl)} · ${connection.checkedAt ? `检查于 ${U.escapeHtml(U.fmtDateTime(connection.checkedAt))}` : '尚未检查'}${connection.lastError ? ` · ${U.escapeHtml(connection.lastError)}` : ''}</span>
            </div>
            <div class="connection-actions">
              <button type="button" class="btn btn-small" data-action="edit" data-id="${U.escapeAttr(connection.id)}">编辑</button>
              <button type="button" class="btn btn-small" data-action="test" data-id="${U.escapeAttr(connection.id)}">测试</button>
              <button type="button" class="btn btn-small" data-action="toggle" data-id="${U.escapeAttr(connection.id)}">${connection.enabled ? '停用' : '启用'}</button>
              <button type="button" class="btn btn-small btn-collapse" data-action="export" data-id="${U.escapeAttr(connection.id)}" aria-label="导出 ${U.escapeAttr(connection.name)}" ${formOpen ? 'disabled' : ''} title="导出此服务器的数据，以便在旧版面板中使用"><i class="ph ph-export btn-collapse-icon" aria-hidden="true"></i><span class="btn-collapse-label">导出</span></button>
              ${
                  armedRemove === connection.id
                      ? `<span class="acc-delete-confirm">
                    <button type="button" class="btn btn-icon btn-small" data-action="cancel-remove" data-id="${U.escapeAttr(connection.id)}" aria-label="取消移除" title="取消移除"><i class="ph ph-x" aria-hidden="true"></i></button>
                    <button type="button" class="btn btn-danger btn-icon btn-small" data-action="remove" data-id="${U.escapeAttr(connection.id)}" aria-label="确认移除 ${U.escapeAttr(connection.name)}" title="移除此服务器并保留其历史记录。"><i class="ph ph-trash" aria-hidden="true"></i></button>
                  </span>`
                      : `<button type="button" class="btn btn-danger btn-small btn-collapse" data-action="arm-remove" data-id="${U.escapeAttr(connection.id)}" aria-label="移除 ${U.escapeAttr(connection.name)}" title="${formOpen ? '请先完成编辑，再移除服务器' : '移除此服务器'}" ${formOpen ? 'disabled' : ''}><i class="ph ph-trash btn-collapse-icon" aria-hidden="true"></i><span class="btn-collapse-label">移除</span></button>`
              }
            </div>
          </article>`
                      )
                      .join('')
                : '<p class="empty-note">尚未配置服务器，请先添加连接。</p>'
        }
      </div>
    </section>`
}

function message(text, ok) {
    const el = U.$('#connection-message', rootEl)
    el.hidden = false
    el.className = `notice ${ok ? 'notice--success' : 'notice--warn'}`
    el.textContent = text
}

function formValues() {
    const form = U.$('#connection-form', rootEl)
    if (!form.reportValidity()) return null
    const data = new FormData(form)
    const edited = connections.find(connection => connection.id === editing)
    const body = {}
    if (!edited?.nameRedacted || data.get('name')) body.name = data.get('name')
    if (!edited?.apiUrlRedacted || data.get('apiUrl')) body.apiUrl = data.get('apiUrl')
    const token = data.get('apiToken')
    if (token || data.has('clearToken') || editing === 'new') body.apiToken = data.has('clearToken') ? '' : token
    return body
}

async function run(action) {
    if (busy) return
    busy = true
    try {
        await action()
    } catch (error) {
        message(error.message, false)
    } finally {
        busy = false
    }
}

function reorderedIds(id, beforeId) {
    const ids = connections.map(connection => connection.id)
    const from = ids.indexOf(id)
    if (from < 0 || (beforeId !== null && !ids.includes(beforeId))) return null
    const to = beforeId === null ? ids.length : ids.indexOf(beforeId)
    ids.splice(from, 1)
    ids.splice(to - (from < to ? 1 : 0), 0, id)
    return ids.every((item, index) => item === connections[index].id) ? null : ids
}

function clearDrag() {
    rootEl
        .querySelectorAll('.connection-row')
        .forEach(row =>
            row.classList.remove(
                'connection-row--dragging',
                'connection-row--drop-before',
                'connection-row--drop-after'
            )
        )
    dragging = null
}

export default {
    id: 'connections',
    label: '连接管理',
    interval: 10000,
    mount(root, ctx) {
        rootEl = root
        context = ctx
        const persistOrder = (ids, focusId) => {
            if (!ids) return
            refreshSequence++
            void run(async () => {
                await context.api.reorderConnections(ids)
                await this.refresh(context, { force: true })
                message('服务器顺序已更新。', true)
                if (focusId) {
                    ;[...root.querySelectorAll('[data-grab]')].find(handle => handle.dataset.grab === focusId)?.focus()
                }
            })
        }
        root.addEventListener('pointerdown', event => {
            const handle = event.target.closest('button[data-grab]')
            if (!handle || handle.disabled || busy || editing !== null || event.button !== 0) return
            refreshSequence++
            dragging = {
                id: handle.dataset.grab,
                pointerId: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                moved: false,
                beforeId: null
            }
            handle.setPointerCapture(event.pointerId)
            handle.closest('.connection-row').classList.add('connection-row--dragging')
        })
        root.addEventListener('pointermove', event => {
            if (!dragging || dragging.pointerId !== event.pointerId) return
            if (!dragging.moved && Math.hypot(event.clientX - dragging.x, event.clientY - dragging.y) < 6) return
            dragging.moved = true
            const rows = [...root.querySelectorAll('.connection-row')]
            rows.forEach(row => row.classList.remove('connection-row--drop-before', 'connection-row--drop-after'))
            const before = rows.find(row => {
                const rect = row.getBoundingClientRect()
                return event.clientY < rect.top + rect.height / 2
            })
            dragging.beforeId = before?.dataset.connectionId || null
            if (before) before.classList.add('connection-row--drop-before')
            else rows.at(-1)?.classList.add('connection-row--drop-after')
            event.preventDefault()
        })
        root.addEventListener('pointerup', event => {
            if (!dragging || dragging.pointerId !== event.pointerId) return
            const { id, beforeId, moved } = dragging
            clearDrag()
            if (moved) persistOrder(reorderedIds(id, beforeId), id)
        })
        root.addEventListener('pointercancel', event => {
            if (dragging?.pointerId === event.pointerId) clearDrag()
        })
        root.addEventListener('keydown', event => {
            if (event.key === 'Escape' && editing !== null && !busy && event.target.closest('#connection-form')) {
                event.preventDefault()
                U.$('#connection-form [data-action="cancel"]', rootEl).click()
                return
            }
            const handle = event.target.closest('button[data-grab]')
            if (
                !handle ||
                handle.disabled ||
                busy ||
                dragging ||
                editing !== null ||
                !['ArrowUp', 'ArrowDown'].includes(event.key)
            )
                return
            event.preventDefault()
            const index = connections.findIndex(connection => connection.id === handle.dataset.grab)
            if (index < 0) return
            const before = event.key === 'ArrowUp' ? connections[index - 1] : connections[index + 2]
            if (event.key === 'ArrowUp' && !before) return
            if (event.key === 'ArrowDown' && index === connections.length - 1) return
            persistOrder(reorderedIds(handle.dataset.grab, before?.id || null), handle.dataset.grab)
        })
        root.addEventListener('submit', event => {
            if (event.target.id !== 'connection-form') return
            event.preventDefault()
            const body = formValues()
            if (!body) return
            void run(async () => {
                if (editing === 'new') await context.api.addConnection(body)
                else await context.api.updateConnection(editing, body)
                location.reload()
            })
        })
        root.addEventListener('click', event => {
            const button = event.target.closest('button[data-action]')
            if (!button || busy || dragging) return
            const { action, id } = button.dataset
            if (editing !== null && ['arm-remove', 'cancel-remove', 'remove', 'export'].includes(action)) return
            if (action === 'remove' && !U.confirmReady(armedAt)) return
            const connection = connections.find(item => item.id === id)
            if (action === 'toggle-token') {
                const input = U.$('#connection-token', rootEl)
                const show = input.type === 'password'
                input.type = show ? 'text' : 'password'
                button.textContent = show ? '隐藏' : '显示'
                button.setAttribute('aria-pressed', String(show))
                return
            }
            if (action === 'arm-remove' || action === 'cancel-remove') {
                armedRemove = action === 'arm-remove' ? id : null
                armedAt = armedRemove ? performance.now() : null
                render()
                const next = action === 'arm-remove' ? 'cancel-remove' : 'arm-remove'
                ;[...rootEl.querySelectorAll(`[data-action="${next}"]`)].find(b => b.dataset.id === id)?.focus()
                return
            }
            if (action === 'add' || action === 'edit' || action === 'cancel') {
                armedRemove = null
                armedAt = null
                const previous = editing
                editing = action === 'add' ? 'new' : action === 'edit' ? id : null
                render()
                if (editing !== null) U.$('#connection-form input:not([type=hidden])', rootEl)?.focus()
                else if (previous === 'new') U.$('[data-action="add"]', rootEl)?.focus()
                else [...rootEl.querySelectorAll('[data-action="edit"]')].find(b => b.dataset.id === previous)?.focus()
                return
            }
            void run(async () => {
                if (action === 'test-form') {
                    const body = formValues()
                    if (!body) return
                    if (editing !== 'new') body.id = editing
                    const result = await context.api.testConnection(body)
                    message(result.message, result.ok)
                } else if (action === 'test' && connection) {
                    const result = await context.api.testConnection({ id })
                    message(`${connection.name}: ${result.message}`, result.ok)
                } else if (action === 'toggle' && connection) {
                    await context.api.updateConnection(id, { enabled: !connection.enabled })
                    location.reload()
                } else if (action === 'export' && connection) {
                    const result = await context.api.exportConnection(id)
                    message(`已导出到数据目录中的 ${result.filename}，其中保留了定时任务设置。`, true)
                } else if (action === 'remove' && connection) {
                    armedRemove = null
                    armedAt = null
                    await context.api.removeConnection(id)
                    location.reload()
                }
            })
        })
    },
    async refresh(ctx, { force = false } = {}) {
        if (editing !== null || dragging || (!force && (busy || rootEl.contains(document.activeElement)))) return
        const sequence = ++refreshSequence
        const next = (await ctx.api.connections()).connections || []
        if (sequence !== refreshSequence || dragging || editing !== null || (!force && busy)) return
        connections = next
        render()
    }
}
