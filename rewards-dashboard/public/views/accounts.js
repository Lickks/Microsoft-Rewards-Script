/* global CSS, document, window */
import * as U from '../util.js'
import { loginPresentation, openAccountLogin } from './accountLogin.js'
import { combineAccounts, loadServers } from '../serverViews.js'
import {
    renderActivity,
    summaryChips,
    migrationChip,
    renderMigration,
    renderLoading,
    renderLoadError,
    pickDay
} from './activityTable.js'

let accountsPayload = null
let rootEl = null
let mounted = false
let context = null

const launching = new Set()
const selectedForBatch = new Set()
const expandedAccounts = new Set()
const expandedFeatures = new Set()
const expandedActivity = new Set() // "email|day|group" rows opened in the points table
const selectedActivityDay = new Map() // lower-cased email -> chosen Rewards day
let groups = []
let includeHistory = false
let refreshSequence = 0
let batchRunning = false

// Two-step delete: a key must be "armed" by a first click before a second
// click on the confirm button actually deletes anything, so there's no way
// to remove an account's dashboard data with a single accidental click.
const deleteArmed = new Set()
const deleteArmedAt = new Map() // key -> when armed; see U.confirmReady
const deleting = new Set()

function statusFor(serverId) {
    const group = groups.find(item => item.server.id === serverId)
    return group?.archived ? group.summary?.status : context?.statusFor(serverId) || group?.summary?.status
}

function controlState(serverId) {
    const status = statusFor(serverId)
    const usable = Boolean(status?.reachable && status?.authOk !== false)
    const running = Boolean(status?.botRunning)
    return { usable, running }
}

function selectableAccounts() {
    return (accountsPayload?.accounts || []).filter(account => account.configured && Number.isInteger(account.index))
}

function canRunAccount({ login }) {
    if (!login || login.state === 'ready') return true
    return login.automatic && ['pending', 'blocked'].includes(login.state)
}

async function runAccount(account) {
    if (!context || !account.configured || !Number.isInteger(account.index)) return

    launching.add(account.key)
    render(rootEl)
    try {
        await context.api.forServer(account.serverId).control('start', { accountIndex: account.index })
        context.toast(`已单独启动 ACCOUNT_${account.index}（${account.email}）。`, 'success')
        context.invalidate()
        await context.refresh()
    } catch (error) {
        context.toast(error.message, error.status === 409 ? 'warn' : 'error')
    } finally {
        launching.delete(account.key)
        render(rootEl)
    }
}

async function deleteAccount(account) {
    if (!context) return

    deleteArmed.delete(account.key)
    deleteArmedAt.delete(account.key)
    expandedFeatures.delete(account.key)
    deleting.add(account.key)
    render(rootEl)
    try {
        await context.api.forServer(account.serverId).deleteDashboardAccount(account.email)
        context.toast(`已从面板移除 ${account.email}。`, 'success')
        context.invalidate()
        await context.refresh()
    } catch (error) {
        context.toast(error.message, error.status === 409 ? 'warn' : 'error')
    } finally {
        deleting.delete(account.key)
        render(rootEl)
    }
}

async function runSelectedAccounts(prepareLogin = false) {
    if (!context) return
    const configured = selectableAccounts()
    const targets = groups.filter(group =>
        configured.some(
            a => a.serverId === group.server.id && selectedForBatch.has(a.key) && (!prepareLogin || a.login)
        )
    )
    if (!targets.length) return
    if (
        targets.length > 1 &&
        !window.confirm(
            `在以下服务器上${prepareLogin ? '准备选中账号的登录' : '运行选中的账号'}？\n\n${targets.map(g => g.server.name).join('\n')}`
        )
    )
        return

    batchRunning = true
    render(rootEl)
    try {
        const results = await Promise.allSettled(
            targets.map(group => {
                const serverAccounts = configured.filter(a => a.serverId === group.server.id)
                const excludedAccountIndexes = serverAccounts
                    .filter(a => !selectedForBatch.has(a.key))
                    .map(a => a.index)
                const client = context.api.forServer(group.server.id)
                const body = excludedAccountIndexes.length ? { excludedAccountIndexes } : {}
                return prepareLogin ? client.prepareLogin(body) : client.control('start', body)
            })
        )
        const failures = results.flatMap((result, index) =>
            result.status === 'rejected' ? [`${targets[index].server.name}: ${result.reason.message}`] : []
        )
        const skips = results.flatMap((result, index) =>
            result.status === 'fulfilled' && result.value?.skippedAccountsNote
                ? [`${targets[index].server.name}：${result.value.skippedAccountsNote}`]
                : []
        )
        const started = results.length - failures.length
        const success = prepareLogin
            ? '已开始准备登录。请查看账号就绪状态。'
            : `已在 ${started} 台服务器上启动账号任务。`
        const messages = started ? [success, ...skips, ...failures] : failures
        context.toast(messages.join(' · '), !started ? 'error' : skips.length || failures.length ? 'warn' : 'success')
        context.invalidate()
        await context.refresh()
    } catch (error) {
        context.toast(error.message, error.status === 409 ? 'warn' : 'error')
    } finally {
        batchRunning = false
        render(rootEl)
    }
}

function renderBatchToolbar(root) {
    const configured = selectableAccounts()
    const configuredIndexes = new Set(configured.map(a => a.key))
    // Drop selections for accounts that disappeared (e.g. .env edited).
    for (const index of [...selectedForBatch]) {
        if (!configuredIndexes.has(index)) selectedForBatch.delete(index)
    }

    const count = selectedForBatch.size
    const total = configured.length

    U.$('#accountsSelectedCountValue', root).textContent = `${count}/${total}`

    const allBtn = U.$('#accountsSelectAll', root)
    allBtn.checked = total > 0 && count === total
    allBtn.indeterminate = count > 0 && count < total
    allBtn.disabled = total === 0

    const selected = configured.filter(a => selectedForBatch.has(a.key))
    const loginSelected = selected.filter(a => a.login)
    const prepareBtn = U.$('#accountsPrepareLogin', root)
    const loginProgress = U.$('#accountsLoginProgress', root)
    prepareBtn.hidden = !configured.some(a => a.login)
    prepareBtn.disabled =
        batchRunning ||
        !loginSelected.length ||
        loginSelected.some(a => {
            const { usable, running } = controlState(a.serverId)
            return !usable || running || ['queued', 'checking', 'needsLogin', 'waiting'].includes(a.login.state)
        })
    const available = selected.filter(canRunAccount).length
    loginProgress.textContent = loginSelected.length ? `${available}/${count} 可运行` : ''

    const runBtn = U.$('#accountsRunSelected', root)
    runBtn.disabled =
        batchRunning ||
        available === 0 ||
        selected.some(account => {
            const { usable, running } = controlState(account.serverId)
            return !usable || running
        })
    U.$('.accounts-run-selected-label', runBtn).textContent = batchRunning ? '正在提交…' : '运行选中账号'
}

function protectionPresentation(account) {
    if (account.streakProtectionEnabled == null) return null

    const remaining = account.streakProtectionRemainingDays
    const days = remaining == null ? '无法读取剩余天数' : `还剩 ${remaining} 天保护`
    const state = account.streakProtectionEnabled ? '开启' : '关闭'
    const streak =
        account.streakCounter == null ? '无法读取连击天数' : `当前连击 ${U.fmtNumber(account.streakCounter)} 天`

    return {
        state,
        days,
        streak,
        pillClass:
            account.streakProtectionEnabled && remaining !== 0
                ? 'pill-success'
                : remaining === 0
                  ? 'pill-warn'
                  : 'pill-idle'
    }
}

function kv(items) {
    return `<dl class="kv">${items
        .map(([k, v]) => `<div><dt>${U.escapeHtml(k)}</dt><dd>${U.escapeHtml(String(v))}</dd></div>`)
        .join('')}</dl>`
}

function detailGroups(a) {
    const groups = []

    groups.push([
        '配置',
        [
            ['已在 .env 中配置', a.configured ? '是' : '否，仅在日志中出现'],
            ...(a.geoLocale ? [['地区', a.geoLocale]] : []),
            ...(a.langCode ? [['语言', a.langCode]] : []),
            ...(a.hasTotp != null ? [['TOTP 密钥', a.hasTotp ? '已设置' : '未设置']] : []),
            ...(a.hasRecoveryEmail != null ? [['恢复邮箱', a.hasRecoveryEmail ? '已设置' : '未设置']] : []),
            [
                '代理',
                a.proxy
                    ? `${a.proxy.url}${a.proxy.port ? `:${a.proxy.port}` : ''}${a.proxy.hasCredentials ? '（需认证）' : ''}`
                    : '无'
            ]
        ]
    ])

    groups.push([
        '运行历史',
        [
            ['连续成功', `${a.successStreak} 次`],
            ['API 记录的运行次数', U.fmtNumber(a.apiRuns)],
            ['已获积分（API 历史）', U.fmtSigned(a.apiTotalCollected)],
            ['上次运行耗时', U.fmtDuration(a.lastDurationSec)],
            ['已加载积分记录', U.fmtNumber(a.historyCount)]
        ]
    ])

    return `<div class="acc-detail-groups">${groups
        .map(
            ([title, items]) => `
        <div class="acc-detail-group">
            <h3 class="acc-detail-group-title">${title}</h3>
            ${kv(items)}
        </div>`
        )
        .join('')}</div>`
}

function renderAccountPanel(a, live) {
    const protection = protectionPresentation(a)
    const status = statusFor(a.serverId)
    const { usable, running } = controlState(a.serverId)
    const displayStatus = U.accountDisplayStatus(a, live, Boolean(status?.botRunning))

    // Accounts now start one at a time (accountDelay), so mid-run there can be
    // several accounts that already finished this run while another is still
    // going - `live` just means "has a record in this run", true for both.
    // The stored account status remains the outcome source. A pending account
    // in the active Control API run can override only the watchdog's synthetic
    // stalled error for display, so finished account outcomes stay intact.
    // Mirrors overview.js: while waiting between accounts, the one named by
    // pendingDelay.nextEmail is up next, so it reads as "pending" rather than
    // whatever its last-observed status happened to be.
    const nextAccountEmail = status?.pendingDelay?.nextEmail || null
    const statusKey = launching.has(a.key)
        ? 'starting'
        : U.sleepRemainingSec(status) != null && a.configured
          ? 'sleeping'
          : displayStatus !== 'running' && nextAccountEmail && a.email === nextAccountEmail
            ? 'pending'
            : displayStatus

    const login = a.login
    const presentation = loginPresentation(login)
    const loginLabels = {
        pending: login?.automatic ? '运行时自动登录' : '待核验',
        queued: login?.hasStoredSession ? '已有会话 · 等待核验' : '等待核验',
        checking: login?.hasStoredSession ? '已有会话 · 核验中' : '正在核验',
        needsLogin: login?.hasStoredSession ? '需重新登录' : '需要登录',
        waiting: login?.platform === 'app' ? '等待 App 授权' : '等待登录',
        ready: '网页已登录',
        blocked: '核验受阻'
    }
    const platform = login?.platform === 'mobile' ? '移动端' : login?.platform === 'desktop' ? '桌面端' : ''
    const appLogin =
        login?.state === 'ready'
            ? login.appAuthorized === undefined
                ? 'App 待验证'
                : login.appAuthorized
                  ? 'App 已授权'
                  : 'App 需授权'
            : ''
    const loginLabel = login
        ? [presentation.label || loginLabels[login.state], platform, appLogin, login.reason, presentation.setupHint]
              .filter(Boolean)
              .join(' · ')
        : ''
    const waiting = presentation?.waiting
    const loginActions = login?.unified
        ? { unified: presentation.action }
        : { desktop: '桌面端登录', mobile: '移动端登录' }
    if (login?.state === 'ready' && (!login.unified || login.appAuthorized === false)) loginActions.app = 'App 授权'
    if (!login?.unified && waiting && login.platform === 'app') loginActions.app = '继续授权'
    const loginDisabled = !usable || running || presentation?.busy || presentation?.setupHint
    const loginButtons =
        login && a.configured && Number.isInteger(a.index)
            ? Object.entries(loginActions)
                  .map(
                      ([value, label]) =>
                          `<button type="button" class="btn btn-small${presentation.highlight ? ' btn-primary' : ''}" data-login-account="${U.escapeAttr(a.key)}" data-platform="${value}" ${loginDisabled || (waiting && !login.unified && value !== 'app') ? 'disabled' : ''}>${label}</button>`
                  )
                  .join('')
            : ''
    const runButton =
        a.configured && Number.isInteger(a.index)
            ? `<button type="button" class="btn${presentation?.highlight ? '' : ' btn-primary'} btn-small acc-run-button" data-run-account="${U.escapeAttr(a.key)}" aria-label="仅运行 ACCOUNT_${a.index}" ${
                  !usable || running || launching.has(a.key) || !canRunAccount(a) ? 'disabled' : ''
              } title="仅运行 ACCOUNT_${a.index}"><i class="ph ph-play acc-run-icon" aria-hidden="true"></i><span class="acc-run-label">${launching.has(a.key) ? '正在启动…' : '单独运行'}</span></button>`
            : ''

    const selectCheckbox =
        a.configured && Number.isInteger(a.index)
            ? `<label class="check acc-batch-select" title="将 ACCOUNT_${a.index} 加入批量运行">
          <input type="checkbox" data-select-account="${U.escapeAttr(a.key)}" aria-label="选中 ACCOUNT_${a.index} 以批量运行" ${selectedForBatch.has(a.key) ? 'checked' : ''}>
          <span>选择</span>
        </label>`
            : ''

    const isExpanded = expandedAccounts.has(a.key)
    const detailsId = `acc-details-${U.escapeAttr(a.key)}`

    const isDeleting = deleting.has(a.key)
    const deleteBlocked = displayStatus === 'running' || launching.has(a.key)
    const deleteButton = a.archived
        ? ''
        : deleteArmed.has(a.key)
          ? `<span class="acc-delete-confirm">
        <button type="button" class="btn btn-icon btn-small" data-cancel-delete="${U.escapeAttr(a.key)}" aria-label="取消移除" ${isDeleting ? 'disabled' : ''} title="取消移除"><i class="ph ph-x" aria-hidden="true"></i></button>
        <button type="button" class="btn btn-danger btn-icon btn-small" data-confirm-delete="${U.escapeAttr(a.key)}" aria-label="确认移除账号" ${isDeleting ? 'disabled' : ''} title="从面板永久移除此账号及其历史记录">
          <i class="ph ph-trash" aria-hidden="true"></i>
        </button>
      </span>`
          : `<button type="button" class="btn btn-danger btn-small btn-collapse" data-arm-delete="${U.escapeAttr(a.key)}" aria-label="移除账号" ${deleteBlocked ? 'disabled' : ''} title="${deleteBlocked ? '账号空闲时才能移除' : '从面板移除此账号及其历史记录'}"><i class="ph ph-trash btn-collapse-icon" aria-hidden="true"></i><span class="btn-collapse-label">移除</span></button>`

    const protectionChip = protection
        ? `<span class="account-rail-icon ${protection.pillClass}" role="img" aria-label="连击保护：${protection.state}" title="连击保护：${protection.state}，${U.escapeAttr(protection.days)}"><i class="ph ${a.streakProtectionEnabled ? 'ph-shield-check' : 'ph-shield'}" aria-hidden="true"></i></span>`
        : ''
    const statusPill = U.pillParts(statusKey)
    const statusIcons = {
        full: 'ph-check-circle',
        success: 'ph-check-circle',
        partial: 'ph-warning-circle',
        skipped: 'ph-skip-forward-circle',
        done: 'ph-check-circle',
        error: 'ph-x-circle',
        crashed: 'ph-x-circle',
        interrupted: 'ph-pause-circle',
        stopped: 'ph-pause-circle',
        running: 'ph-circle-notch',
        starting: 'ph-circle-notch',
        stopping: 'ph-stop-circle',
        pending: 'ph-clock',
        sleeping: 'ph-moon',
        stalled: 'ph-pause-circle',
        idle: 'ph-minus-circle'
    }
    const statusRail = `
    <aside class="account-status-rail" aria-label="账号状态">
      <span class="account-rail-icon ${statusPill.cls}" role="img" aria-label="${U.escapeAttr(statusPill.label)}" title="${U.escapeAttr(statusPill.label)}"><i class="ph ${statusIcons[statusKey] || statusIcons.idle}" aria-hidden="true"></i></span>
    </aside>`
    const featuresOpen = expandedFeatures.has(a.key)
    // Per-activity accounting from the stored run history. An account with no
    // data yet (a script upgraded from before v5) shows a migration notice until
    // its first full v5 run; an account the script skipped (for example for a
    // high bot score) shows that instead of an empty table.
    const emailKey = a.email.trim().toLowerCase()
    const group = groups.find(item => item.server.id === a.serverId)
    const activityPayload = group?.activityDays
    const activityError = group?.errors.find(error => error.startsWith('activityDays:'))
    const actDays = activityPayload?.accounts?.[emailKey] || null
    let activityBody
    let activitySummary = ''
    if (actDays?.length) {
        activityBody = renderActivity(actDays, {
            email: a.key,
            selectedDay: selectedActivityDay.get(a.key),
            expanded: expandedActivity
        })
        activitySummary = summaryChips(pickDay(actDays, selectedActivityDay.get(a.key)))
    } else if (activityPayload?.synced) {
        activityBody = renderMigration(activityPayload.scriptMajor)
        activitySummary = migrationChip(activityPayload.scriptMajor)
    } else if (activityPayload?.syncError || activityError) {
        activityBody = renderLoadError(activityPayload?.syncError || activityError)
    } else {
        activityBody = renderLoading(activityPayload ? '正在同步运行记录…' : undefined)
    }
    const featureDetails = `<details class="account-feature-details" data-feature-details="${U.escapeAttr(a.key)}" ${featuresOpen ? 'open' : ''}>
      <summary><span class="acc-detail-toggle account-feature-caret" aria-hidden="true"><i class="ph ph-caret-right"></i></span><span>活动状态</span>${activitySummary ? `<span class="act-summary-verdict">${activitySummary}</span>` : ''}</summary>
      ${activityBody}
    </details>`

    return `
    <div class="panel account-detail-panel" data-server-id="${U.escapeAttr(a.serverId)}">
      <div class="account-primary-row">
        ${statusRail}
        <div class="account-card-main">
          <div class="panel-head">
            <h2>
                <button type="button" class="acc-detail-toggle" data-toggle-details="${U.escapeAttr(a.key)}" aria-expanded="${isExpanded}" aria-controls="${detailsId}" title="${isExpanded ? '收起详情' : '展开详情'}"><i class="ph ph-caret-right" aria-hidden="true"></i></button>
              ${U.escapeHtml(a.email)}
            </h2>
            ${a.index != null ? `<span class="tag-mini acc-tag-account-id">ACCOUNT_${a.index}</span>` : ''}
            ${a.configured ? '' : '<span class="tag-mini">unconfigured</span>'}
            ${loginLabel ? `<span class="hint">${U.escapeHtml(loginLabel)}</span>` : ''}
          </div>
        </div>
        <span class="acc-detail-actions">${selectCheckbox}${loginButtons}${runButton}</span>
      </div>
      <div class="panel-body account-detail-body" id="${detailsId}" ${isExpanded ? '' : 'hidden'}>
        ${detailGroups(a)}
      </div>
      <div class="account-secondary-row">
        <aside class="account-protection-rail" aria-label="连击保护">${protectionChip}</aside>
        ${featureDetails}
        <div class="acc-feature-actions">${deleteButton}</div>
      </div>
    </div>`
}

function render(root) {
    const container = U.$('#accountsContainer', root)
    const accounts = accountsPayload?.accounts || []

    const errEl = U.$('#accountsError', root)
    if (errEl) {
        errEl.hidden = !accountsPayload?.apiError
        if (accountsPayload?.apiError) errEl.textContent = accountsPayload.apiError
    }

    if (!accounts.length) {
        container.innerHTML = '<p class="empty-note" style="padding:1.25rem">尚无已配置或从日志发现的账号。</p>'
        renderBatchToolbar(root)
        return
    }

    const hasRemovedHistory = accounts.some(account =>
        groups.some(group => group.server.id === account.serverId && group.server.deletedAt)
    )
    container.innerHTML = accounts
        .map((a, index) => {
            const live = U.runAccountMap(statusFor(a.serverId)).get(a.email.trim().toLowerCase()) || null
            const header =
                index === 0 || accounts[index - 1].serverId !== a.serverId
                    ? `<h2 class="account-server-heading${hasRemovedHistory ? '' : ' multi-server-only'}">${U.escapeHtml(a.serverName)}</h2>`
                    : ''
            return header + renderAccountPanel(a, live)
        })
        .join('')

    container.querySelectorAll('button[data-run-account]').forEach(btn =>
        btn.addEventListener('click', () => {
            const account = accounts.find(a => a.key === btn.dataset.runAccount)
            if (account) runAccount(account)
        })
    )

    container.querySelectorAll('button[data-login-account]').forEach(btn =>
        btn.addEventListener('click', () => {
            const account = accounts.find(a => a.key === btn.dataset.loginAccount)
            if (account) void openAccountLogin(account, btn.dataset.platform, context)
        })
    )

    container.querySelectorAll('input[data-select-account]').forEach(input =>
        input.addEventListener('change', () => {
            const key = input.dataset.selectAccount
            if (input.checked) selectedForBatch.add(key)
            else selectedForBatch.delete(key)
            renderBatchToolbar(root)
        })
    )

    container.querySelectorAll('details[data-feature-details]').forEach(details =>
        details.addEventListener('toggle', () => {
            const key = details.dataset.featureDetails
            if (details.open) expandedFeatures.add(key)
            else expandedFeatures.delete(key)
        })
    )

    container.querySelectorAll('select[data-act-day-select]').forEach(sel =>
        sel.addEventListener('change', () => {
            const email = sel.dataset.actDaySelect
            selectedActivityDay.set(email, sel.value)
            render(root)
            container.querySelector(`select[data-act-day-select="${CSS.escape(email)}"]`)?.focus()
        })
    )

    container.querySelectorAll('button[data-act-toggle]').forEach(btn =>
        btn.addEventListener('click', () => {
            const key = btn.dataset.actToggle
            if (expandedActivity.has(key)) expandedActivity.delete(key)
            else expandedActivity.add(key)
            render(root)
            container.querySelector(`button[data-act-toggle="${CSS.escape(key)}"]`)?.focus()
        })
    )

    container.querySelectorAll('button[data-toggle-details]').forEach(btn =>
        btn.addEventListener('click', () => {
            const key = btn.dataset.toggleDetails
            if (expandedAccounts.has(key)) expandedAccounts.delete(key)
            else expandedAccounts.add(key)
            render(root)
        })
    )

    container.querySelectorAll('button[data-arm-delete]').forEach(btn =>
        btn.addEventListener('click', () => {
            deleteArmed.add(btn.dataset.armDelete)
            deleteArmedAt.set(btn.dataset.armDelete, performance.now())
            render(root)
        })
    )

    container.querySelectorAll('button[data-cancel-delete]').forEach(btn =>
        btn.addEventListener('click', () => {
            deleteArmed.delete(btn.dataset.cancelDelete)
            deleteArmedAt.delete(btn.dataset.cancelDelete)
            render(root)
        })
    )

    container.querySelectorAll('button[data-confirm-delete]').forEach(btn =>
        btn.addEventListener('click', () => {
            const key = btn.dataset.confirmDelete
            if (!U.confirmReady(deleteArmedAt.get(key))) return
            const account = accounts.find(a => a.key === key)
            if (account) deleteAccount(account)
        })
    )

    renderBatchToolbar(root)
}

export default {
    id: 'accounts',
    label: '账号',
    interval: 10000,

    mount(root, ctx) {
        rootEl = root
        context = ctx
        root.innerHTML = `
      <p class="notice notice--warn" id="accountsError" hidden></p>
      <div class="panel batch-select-box" id="accountsBatchToolbar">
          <div class="batch-select-header">
              <h2 class="batch-select-title">批量运行</h2>
              <div class="batch-select-controls">
                  <label class="check">
                      <input type="checkbox" id="accountsSelectAll">
                      <span>全选</span>
                  </label>
                  <span class="hint" id="accountsSelectedCount"><span id="accountsSelectedCountValue">0/0</span><span class="accounts-selected-label"> 已选</span></span>
                  <span class="hint" id="accountsLoginProgress" aria-live="polite"></span>
                  <button type="button" class="btn btn-small" id="accountsPrepareLogin" hidden>重新核验</button>
                  <button type="button" class="btn btn-primary btn-small accounts-run-selected" id="accountsRunSelected" aria-label="运行选中账号" title="运行选中账号" disabled><i class="ph ph-play accounts-run-selected-icon" aria-hidden="true"></i><span class="accounts-run-selected-label">运行选中账号</span></button>
              </div>
          </div>
      </div>
      <div id="accountsContainer">
          <p class="empty-note" style="padding:1.25rem">正在加载账号配置…</p>
      </div>
      <section class="panel toggle-banner" aria-labelledby="accounts-history-heading">
        <div class="toggle-banner-copy">
          <h2 class="toggle-banner-title" id="accounts-history-heading">包含已移除和已停用的服务器</h2>
          <p class="toggle-banner-help">以只读方式显示保留的账号。</p>
        </div>
        <label class="toggle-banner-toggle">
          <input type="checkbox" id="accountsIncludeHistory" role="switch" aria-label="包含已移除和已停用的服务器" ${includeHistory ? 'checked' : ''}>
          <span class="toggle-banner-track" aria-hidden="true"></span>
        </label>
      </section>
      <p class="hint" style="margin-top: 1.5rem;">请在脚本的 <code>.env</code> 文件中使用 <code>ACCOUNT_N_*</code> 配置账号。
      控制 API 会返回完整邮箱地址。密码、恢复邮箱地址、TOTP 密钥和代理凭据会保留在脚本端。</p>
    `
        mounted = true

        U.$('#accountsIncludeHistory', root).addEventListener('change', event => {
            includeHistory = event.target.checked
            void this.refresh(context).catch(error => context.toast(error.message, 'error'))
        })
        U.$('#accountsSelectAll', root).addEventListener('change', e => {
            const configured = selectableAccounts()
            if (e.target.checked) configured.forEach(a => selectedForBatch.add(a.key))
            else selectedForBatch.clear()
            render(root)
        })

        U.$('#accountsPrepareLogin', root).addEventListener('click', () => {
            void runSelectedAccounts(true)
        })
        U.$('#accountsRunSelected', root).addEventListener('click', () => {
            runSelectedAccounts()
        })
    },

    async refresh(ctx) {
        context = ctx
        // Don't rebuild the DOM underneath an open day picker.
        if (document.activeElement?.matches?.('select[data-act-day-select]')) return
        const sequence = ++refreshSequence
        const nextGroups = await loadServers(ctx.api, ['summary', 'accounts', 'activityDays'], {
            historical: includeHistory
        })
        if (sequence !== refreshSequence) return
        groups = nextGroups
        accountsPayload = {
            ...combineAccounts(groups),
            apiError: groups
                .flatMap(group =>
                    [...group.errors, group.accounts?.apiError]
                        .filter(Boolean)
                        .map(error => `${group.server.name}: ${error}`)
                )
                .join(' · ')
        }
        this.redraw(ctx)
    },

    onState(status, ctx) {
        if (rootEl?.contains(document.activeElement)) return
        this.redraw(ctx)
    },
    redraw(ctx) {
        context = ctx || context
        if (!mounted || !accountsPayload) return
        render(rootEl)
    }
}
