import * as U from '../util.js'

const PRESETS = [
    ['每天 09:00', '0 9 * * *'],
    ['每天两次（09:00、21:00）', '0 9,21 * * *'],
    ['每 6 小时', '0 */6 * * *'],
    ['每 12 小时', '0 */12 * * *'],
    ['工作日 08:00', '0 8 * * 1-5']
]

const TARGET_LABEL = {
    local: '当前面板',
    remote: '脚本容器（Docker cron）'
}

const RESULT_LABELS = {
    started: '已开始运行',
    'started after dashboard restart': '面板重启后已补跑',
    'skipped (a run was already in progress)': '已有任务在运行，已跳过',
    'skipped (the API already had a run active)': '控制 API 已有任务在运行，已跳过',
    'missed run skipped after dashboard restart': '面板重启后已跳过错过的任务'
}

function resultLabel(result) {
    if (!result) return '\u2013'
    const grace = /^missed run skipped \(outside (\d+)-minute grace period\)$/.exec(result)
    if (grace) return `超过 ${grace[1]} 分钟宽限时间，已跳过`
    if (result.startsWith('failed: ')) return `运行失败：${result.slice(8)}`
    return Object.hasOwn(RESULT_LABELS, result) ? RESULT_LABELS[result] : result
}

let rootEl = null
let data = { local: null, remote: null, remoteSupported: false }
let target = 'local'
let initialTargetChosen = false
let current = null
let dirty = false
let accountOptions = []
let context = null
let descriptionSequence = 0
let cronValid = false
let saving = false
let refreshSequence = 0

function syncCurrent() {
    current = data ? data[target] : null
}

function fields() {
    const base = {
        enabled: U.$('#schedEnabled', rootEl).checked,
        cron: U.$('#schedCron', rootEl).value.trim(),
        skipIfRunning: U.$('#schedSkip', rootEl).checked,
        excludedAccountIndexes: U.$$('input[data-exclude-account]:checked', rootEl).map(input =>
            Number(input.dataset.excludeAccount)
        )
    }
    if (target === 'local') {
        base.misfirePolicy = U.$('#schedMisfire', rootEl).value
        base.misfireGraceMinutes = Number(U.$('#schedGrace', rootEl).value)
    }
    return base
}

function markDirty() {
    dirty = true
    U.$('#schedSave', rootEl).disabled = !cronValid
}

function paintTargetToggle() {
    const remoteBtn = U.$('#schedTargetRemote', rootEl)
    const localBtn = U.$('#schedTargetLocal', rootEl)
    if (!remoteBtn || !localBtn) return

    remoteBtn.hidden = !data.remoteSupported
    if (target === 'remote' && !data.remoteSupported) target = 'local'

    localBtn.setAttribute('aria-pressed', String(target === 'local'))
    localBtn.classList.toggle('seg-btn--active', target === 'local')
    remoteBtn.setAttribute('aria-pressed', String(target === 'remote'))
    remoteBtn.classList.toggle('seg-btn--active', target === 'remote')

    const bothActive = Boolean(data.local?.enabled && data.remote?.enabled && data.remoteSupported)
    const warning = U.$('#schedDualWarning', rootEl)
    if (warning) warning.hidden = !bothActive

    const note = U.$('#schedTargetNote', rootEl)
    if (note) {
        note.textContent =
            target === 'remote'
                ? '由脚本容器内的 cron 执行，面板离线时仍可触发。容器停止期间的任务直接跳过。'
                : '由面板进程触发，面板需要在线。错过的任务可按下方策略补跑。'
    }
}

function paint() {
    descriptionSequence++
    cronValid = false
    syncCurrent()
    paintTargetToggle()

    const misfireGroup = U.$('#schedMisfireGroup', rootEl)
    if (misfireGroup) misfireGroup.hidden = target === 'remote'
    U.$('#schedLoading', rootEl).hidden = true

    if (!current) {
        U.$('#schedFormBody', rootEl).hidden = true
        U.$('#schedUnavailable', rootEl).hidden = false
        U.$('#schedSave', rootEl).disabled = true
        return
    }
    U.$('#schedFormBody', rootEl).hidden = false
    U.$('#schedUnavailable', rootEl).hidden = true

    U.$('#schedEnabled', rootEl).checked = Boolean(current.enabled)
    U.$('#schedCron', rootEl).value = current.cron || ''
    U.$('#schedSkip', rootEl).checked = current.skipIfRunning !== false
    if (target === 'local') {
        U.$('#schedMisfire', rootEl).value = current.misfirePolicy || 'skip'
        U.$('#schedGrace', rootEl).value = current.misfireGraceMinutes || 60
        U.$('#schedGraceField', rootEl).hidden = U.$('#schedMisfire', rootEl).value !== 'grace-period'
    }
    renderAccountExclusions()

    U.$('#schedNext', rootEl).textContent = current.enabled
        ? current.nextRunAt
            ? `${U.fmtDateTime(current.nextRunAt)} (${U.fmtRelative(current.nextRunAt)})`
            : '未安排'
        : '已停用'

    if (target === 'local') {
        U.$('#schedLast', rootEl).textContent = current.lastTriggeredAt
            ? U.fmtDateTime(current.lastTriggeredAt)
            : '\u2013'
        U.$('#schedResult', rootEl).textContent = resultLabel(current.lastResult)
    } else {
        U.$('#schedLast', rootEl).textContent = '\u2013'
        U.$('#schedResult', rootEl).textContent = '请在「运行记录」查看结果。'
    }

    const excluded = current.excludedAccountIndexes || []
    U.$('#schedExcluded', rootEl).textContent = excluded.length
        ? excluded.map(index => `ACCOUNT_${index}`).join(', ')
        : '无'

    const tzLabel = U.$('#schedTz', rootEl)
    if (target === 'local') {
        const offset = current.timezoneOffsetMinutes
        const sign = offset >= 0 ? '+' : '-'
        const abs = Math.abs(offset || 0)
        tzLabel.textContent =
            offset == null
                ? '\u2013'
                : `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
    } else {
        tzLabel.textContent = current.timezone || '\u2013'
    }

    dirty = false
    U.$('#schedSave', rootEl).disabled = true
    describe(current.cron || '')
}

function renderAccountExclusions() {
    const host = U.$('#schedAccounts', rootEl)
    if (!host) return
    if (!accountOptions.length) {
        host.innerHTML = '<p class="empty-note">暂无可用的已配置账号。</p>'
        return
    }
    const excluded = new Set(current?.excludedAccountIndexes || [])
    host.innerHTML = accountOptions
        .map(
            account => `<label class="check check--row">
                <input type="checkbox" data-exclude-account="${account.index}" ${excluded.has(account.index) ? 'checked' : ''}>
                <span>排除 <strong>ACCOUNT_${account.index}</strong> \u2014 ${U.escapeHtml(account.email)}</span>
            </label>`
        )
        .join('')
    U.$$('input[data-exclude-account]', host).forEach(input => input.addEventListener('change', markDirty))
}

async function describe(expr) {
    const out = U.$('#schedDesc', rootEl)
    const sequence = ++descriptionSequence
    cronValid = false
    U.$('#schedSave', rootEl).disabled = true
    if (!expr) {
        out.textContent = '请输入包含 5 个字段的 Cron 表达式。'
        out.className = 'sched-desc'
        return
    }
    try {
        const res = await context.api.describeCron(expr)
        if (sequence !== descriptionSequence) return
        cronValid = res.valid
        out.textContent = res.valid ? res.description : res.error
        out.className = `sched-desc ${res.valid ? 'sched-desc--ok' : 'sched-desc--bad'}`
        U.$('#schedSave', rootEl).disabled = !res.valid || !dirty
    } catch (error) {
        if (sequence !== descriptionSequence) return
        out.textContent = `无法验证 Cron 表达式：${error.message}`
        out.className = 'sched-desc sched-desc--bad'
        U.$('#schedSave', rootEl).disabled = true
    }
}

export default {
    id: 'schedule',
    label: '定时任务',
    interval: 30000,

    mount(root, ctx) {
        rootEl = root
        context = ctx
        root.innerHTML = `
            <section class="panel" aria-labelledby="sched-heading">
                <div class="panel-head">
                    <h2 id="sched-heading">自动运行</h2>
                    <span class="panel-sub">选择负责触发任务的调度器</span>
                </div>

                <div class="seg" id="schedTargetToggle" role="radiogroup" aria-label="调度器位置">
                    <button type="button" class="seg-btn seg-btn--active" id="schedTargetLocal" data-target="local" aria-pressed="true">${U.escapeHtml(TARGET_LABEL.local)}</button>
                    <button type="button" class="seg-btn" id="schedTargetRemote" data-target="remote" aria-pressed="false" hidden>${U.escapeHtml(TARGET_LABEL.remote)}</button>
                </div>
                <p class="hint" id="schedTargetNote"></p>
                <p class="empty-note chart-empty" id="schedDualWarning" hidden>
                    &#9888; 两个调度器均已启用，可能重复触发任务。请关闭其中一个。
                </p>

                <p class="empty-note" id="schedLoading">正在加载定时任务…</p>
                <div class="form" id="schedFormBody" hidden>
                    <label class="check check--row">
                        <input type="checkbox" id="schedEnabled">
                        <span><strong>已启用</strong> ，按下方计划触发任务</span>
                    </label>

                    <div id="schedMisfireGroup">
                        <label class="field">
                            <span>面板离线期间错过任务时</span>
                            <select id="schedMisfire" class="input">
                                <option value="skip">跳过</option>
                                <option value="run-on-startup">启动后补跑一次</option>
                                <option value="grace-period">仅在宽限时间内补跑</option>
                            </select>
                        </label>

                        <label class="field" id="schedGraceField" hidden>
                            <span>宽限时间（分钟）</span>
                            <input id="schedGrace" class="input" type="number" min="1" max="1440" value="60">
                        </label>
                    </div>

                    <fieldset class="field">
                        <legend>排除的账号</legend>
                        <div id="schedAccounts" class="schedule-account-list">
                            <p class="empty-note">正在加载已配置的账号…</p>
                        </div>
                    </fieldset>

                    <label class="field">
                        <span>Cron 表达式</span>
                        <input id="schedCron" class="input input--mono" type="text" placeholder="0 9 * * *"
                               spellcheck="false" autocomplete="off" aria-describedby="schedDesc">
                    </label>
                    <p class="sched-desc" id="schedDesc"></p>

                    <div class="preset-row" id="schedPresets">
                        ${PRESETS.map(
                            ([label, expr]) =>
                                `<button type="button" class="chip-btn" data-cron="${U.escapeAttr(expr)}" title="${U.escapeAttr(expr)}">${U.escapeHtml(label)}</button>`
                        ).join('')}
                    </div>

                    <label class="check check--row">
                        <input type="checkbox" id="schedSkip">
                        <span><strong>已有任务运行时跳过</strong> ，避免任务同时运行</span>
                    </label>

                    <div class="form-actions">
                        <button type="button" id="schedSave" class="btn btn-primary" disabled>保存定时任务</button>
                        <button type="button" id="schedReset" class="btn">放弃更改</button>
                    </div>
                </div>
                <p class="empty-note" id="schedUnavailable" hidden>
                    无法读取此调度器的状态。面板会自动重试。如果问题持续，请检查控制 API 是否可访问。要通过面板编辑容器调度，请设置 <code>API_ALLOW_SCHEDULE_WRITE=true</code>。
                </p>
            </section>

            <section class="panel" aria-labelledby="sched-state-heading">
                <div class="panel-head"><h2 id="sched-state-heading">当前状态</h2></div>
                <dl class="kv">
                    <div><dt>下次运行</dt><dd id="schedNext">\u2013</dd></div>
                    <div><dt>上次触发</dt><dd id="schedLast">\u2013</dd></div>
                    <div><dt>上次结果</dt><dd id="schedResult">\u2013</dd></div>
                    <div><dt>排除的账号</dt><dd id="schedExcluded">\u2013</dd></div>
                    <div><dt>时区</dt><dd id="schedTz">\u2013</dd></div>
                </dl>
                <p class="hint">各调度器分别使用所在进程或容器的 <code>TZ</code>。面板重新上线后会按设置处理错过的任务。脚本容器停止期间的任务会跳过。</p>
            </section>`

        const cronInput = U.$('#schedCron', root)
        const describeInput = U.debounce(() => describe(cronInput.value.trim()), 250)
        cronInput.addEventListener('input', () => {
            descriptionSequence++
            cronValid = false
            markDirty()
            describeInput()
        })
        U.$('#schedEnabled', root).addEventListener('change', markDirty)
        U.$('#schedSkip', root).addEventListener('change', markDirty)
        U.$('#schedMisfire', root).addEventListener('change', event => {
            U.$('#schedGraceField', root).hidden = event.target.value !== 'grace-period'
            markDirty()
        })
        U.$('#schedGrace', root).addEventListener('input', markDirty)

        U.$('#schedPresets', root).addEventListener('click', e => {
            const btn = e.target.closest('button[data-cron]')
            if (!btn) return
            cronInput.value = btn.dataset.cron
            markDirty()
            describe(btn.dataset.cron)
        })

        U.$('#schedTargetToggle', root).addEventListener('click', e => {
            const btn = e.target.closest('button[data-target]')
            if (!btn || btn.hidden) return
            const next = btn.dataset.target
            if (next === target) return
            if (dirty && !window.confirm('放弃未保存的更改并切换调度器？')) {
                return
            }
            target = next
            paint()
        })

        U.$('#schedReset', root).addEventListener('click', () => paint())

        U.$('#schedSave', root).addEventListener('click', async () => {
            const patch = fields()
            const btn = U.$('#schedSave', root)
            if (accountOptions.length && patch.excludedAccountIndexes.length >= accountOptions.length) {
                U.toast('定时任务至少需要包含一个账号。', 'error')
                return
            }
            btn.disabled = true
            saving = true
            refreshSequence++
            try {
                data = await ctx.api.saveSchedule(patch, target)
                paint()
                U.toast(
                    patch.enabled
                        ? `已启用定时任务（${TARGET_LABEL[target]}）。`
                        : `已停用定时任务（${TARGET_LABEL[target]}）。`,
                    'success'
                )
                ctx.invalidate()
            } catch (e) {
                btn.disabled = false
                U.toast(e.message, 'error')
            } finally {
                saving = false
            }
        })
    },

    async refresh(ctx) {
        context = ctx
        if (dirty || saving) return
        const sequence = ++refreshSequence
        let scheduleResp
        let accountsPayload
        try {
            ;[scheduleResp, accountsPayload] = await Promise.all([ctx.api.schedule(), ctx.api.accounts(0)])
        } catch (error) {
            if (sequence === refreshSequence && !dirty && !saving) {
                U.$('#schedLoading', rootEl).hidden = true
                U.$('#schedFormBody', rootEl).hidden = true
                U.$('#schedUnavailable', rootEl).hidden = false
            }
            throw error
        }
        if (sequence !== refreshSequence || dirty || saving) return
        data = scheduleResp

        // Land on whichever scheduler is actually doing something, the first
        // time we have real data to look at. Only ever runs once — after that,
        // whatever the person clicked wins, including on later refreshes.
        if (!initialTargetChosen) {
            initialTargetChosen = true
            target = data.remoteSupported && data.remote?.enabled && !data.local?.enabled ? 'remote' : 'local'
        }

        accountOptions = (accountsPayload.accounts || []).filter(
            account => account.configured && Number.isInteger(account.index)
        )
        paint()
    },

    canChangeServer() {
        if (saving) {
            U.toast('请等待定时任务保存完成。', 'warn')
            return false
        }
        return !dirty || window.confirm('放弃未保存的定时任务更改并切换服务器？')
    }
}
