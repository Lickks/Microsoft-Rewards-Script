import * as U from '../util.js'

/**
 * Renders one account's activity accounting for one Rewards day:
 *   - a points table (one row per activity group, expandable to its items)
 *   - a reconciliation footer (collected vs attributed vs unattributed)
 *   - a streak board and streak/level facts
 *
 * Input comes from GET /api/activity-days (see lib/activityModel.js). Every
 * function here is pure: state (selected day, expanded rows) is owned by the
 * caller and passed in.
 */

const STATES = {
    done: { label: '已完成', icon: 'ph-check-circle', cls: 'done' },
    // v4 reports points per source but never says an activity was completed.
    reported: { label: '已上报', icon: 'ph-receipt', cls: 'reported' },
    partial: { label: '部分完成', icon: 'ph-circle-half', cls: 'partial' },
    unverified: { label: '未验证', icon: 'ph-question', cls: 'unverified' },
    unavailable: { label: '未提供', icon: 'ph-prohibit', cls: 'unavailable' },
    attention: { label: '需处理', icon: 'ph-warning-circle', cls: 'attention' },
    pending: { label: '待处理', icon: 'ph-clock', cls: 'pending' },
    'n/a': { label: '不适用', icon: 'ph-minus-circle', cls: 'na' }
}

// Plain-language text for the cause codes produced by classifyDetail() and the
// script's own reason codes. Unknown codes fall back to the script's message.
const CAUSE_TEXT = {
    confirmed: '已确认',
    'not-offered': '此账号未提供此活动',
    'likely-not-offered': '可能未提供（此账号无连击记录）',
    'listed-without-card': 'Microsoft 已列出此活动，页面上没有对应卡片',
    'not-applicable': '不适用',
    'quota-unavailable': '无法读取额度',
    'activation-data-unavailable': '无法读取活动数据',
    'offer-not-confirmed': '未确认是否完成',
    'claim-not-confirmed': '未确认是否领取',
    'claimable-bonus-unknown': '可领取的奖励未知',
    'offer-progress-unchanged': '未检测到进度变化',
    'switch-unavailable': '无法确认',
    'desktop-token-unavailable': '无法确认',
    'ambiguous-target': '脚本无法确定应点击的按钮',
    'activation-control-missing': '页面上未找到操作控件',
    'search-attempt-limit-reached': '已达搜索尝试上限',
    'earn-pass-incomplete': '赚取积分页面处理未完成',
    'step-incomplete': '步骤尚未完成',
    failed: '失败'
}

const humanize = code =>
    String(code || '')
        .replace(/[-_]+/g, ' ')
        .replace(/^./, c => c.toUpperCase())

const shorten = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}\u2026` : text)

// A failure's own error text is the useful part ("net::ERR_HTTP2_PROTOCOL_ERROR"),
// so show it instead of a bare "失败".
const causeText = item =>
    item.cause === 'failed' && item.message
        ? `失败：${shorten(item.message, 140)}`
        : CAUSE_TEXT[item.cause] || item.message || humanize(item.cause || item.reason)

/**
 * A chip that collapses to icons on mobile (see the Accounts mobile block in
 * style.css). The words stay in the DOM for screen readers and in the tooltip;
 * `short` is trusted HTML (an icon and/or a count) shown beside the icon when
 * collapsed. `iconAlways: false` keeps the icon mobile-only, so a chip that has
 * never had one does not gain it on desktop.
 */
function compactChip(cls, label, icon, short, iconAlways) {
    return `<span class="act-state act-state--${cls}" title="${U.escapeAttr(label)}"><i class="ph ${icon}${iconAlways ? '' : ' act-icon-mobile'}" aria-hidden="true"></i><span class="act-state-label">${U.escapeHtml(label)}</span>${short ? `<span class="act-state-short" aria-hidden="true">${short}</span>` : ''}</span>`
}

export function stateChip(state, labelOverride, iconOverride, short) {
    const s = STATES[state] || STATES['n/a']
    const label = labelOverride || s.label
    const icon = iconOverride || s.icon
    if (short !== undefined) return compactChip(s.cls, label, icon, short, true)
    return `<span class="act-state act-state--${s.cls}"><i class="ph ${icon}" aria-hidden="true"></i>${U.escapeHtml(label)}</span>`
}

const ESTIMATE_HINT = '根据活动前后的余额变化估算。脚本尚未验证此积分，合计时不会计入。'

function pointsCell(points, known, estimated = 0) {
    if (points > 0)
        return `<span class="act-pts">${U.fmtSigned(points)}${known ? '' : `<sup class="act-pts-unknown" title="${U.escapeAttr(estimated > 0 ? `部分积分未上报（按余额变化估算还有约 ${estimated} 积分）` : '此组部分积分未由脚本上报')}">?</sup>`}</span>`
    if (!known && estimated > 0)
        return `<span class="act-pts act-pts--est" title="${U.escapeAttr(ESTIMATE_HINT)}">~${U.fmtSigned(estimated)}</span>`
    if (!known) return '<span class="act-pts act-pts--unknown" title="脚本未上报此活动的积分">?</span>'
    return '<span class="act-pts act-pts--zero">\u2013</span>'
}

/** "Oct week 4: 6/8 · 2 locked (as of Oct 28)" for each known punch card. */
export function punchcardText(cards) {
    return (cards || [])
        .map(c => {
            const bits = [`${c.done}/${c.total}`]
            if (c.done >= c.total) bits[0] += ' 已完成'
            if (c.locked) bits.push(`${c.locked} 项未解锁`)
            if (c.points != null)
                bits.push(
                    `${U.fmtSigned(c.points)}${c.pointsAvailable != null ? ` / ${U.fmtNumber(c.pointsAvailable)}` : ''} 积分`
                )
            let text = `${c.title ? `${c.title}: ` : ''}${bits.join(' \u00b7 ')}`
            if (c.asOf) text += `（截至 ${U.localDateLabel(c.asOf, { month: 'short', day: 'numeric' })}）`
            return text
        })
        .join('; ')
}

function groupDetail(g, day) {
    const parts = []
    if (g.id === 'promotions' && day.schema === 'v4') parts.push('每日任务和更多活动合并上报')
    let sameCause = false
    const active = g.items.length - g.counts.unavailable - g.counts['n/a']

    if (g.id === 'punchcards' && day.punchcards && day.punchcards.length) {
        parts.push(punchcardText(day.punchcards))
    }
    if (g.id === 'search' && day.searchSummary) {
        const s = day.searchSummary
        parts.push(
            `桌面端 ${U.fmtNumber(s.desktop)} · 移动端 ${U.fmtNumber(s.mobile)}${s.bonus ? ` · 额外 ${U.fmtNumber(s.bonus)}` : ''}`
        )
    } else if (g.items.length > 1 && active > 0) {
        // Desktop and mobile flows often report the same problem twice; say it once.
        const live = g.items.filter(it => it.state !== 'unavailable' && it.state !== 'n/a')
        sameCause = !g.counts.done && live.every(it => it.cause === live[0].cause)
        parts.push(sameCause ? causeText(live[0]) : `已完成 ${g.counts.done}/${active}`)
    } else if (g.id === 'edge-browsing' && day.schema === 'v4' && g.items.length === 1 && g.items[0].message) {
        parts.push(g.items[0].message) // e.g. "6/6 reports"
    } else if (g.items.length === 1 && g.state !== 'done' && g.state !== 'reported') {
        parts.push(causeText(g.items[0]))
    }
    if (g.items.length > 1 && !sameCause) {
        if (g.counts.attention) parts.push(`${g.counts.attention} 项需处理`)
        if (g.counts.unverified) parts.push(`${g.counts.unverified} 项未验证`)
    }
    if (!g.pointsKnown && g.counts.done && !(g.id === 'edge-browsing' && day.schema === 'v4'))
        parts.push(g.estimatedPoints > 0 ? `按余额估算约 ${U.fmtNumber(g.estimatedPoints)} 积分` : '积分未上报')
    return parts.join(' \u00b7 ')
}

// In narrow cards the Detail column is hidden (CSS) and this line shows under the name instead.
const inlineDetail = text => (text ? `<span class="act-detail-inline">${U.escapeHtml(text)}</span>` : '')

function itemRows(g, keyBase, hidden) {
    return g.items
        .map(it => {
            const name = it.title || it.label || it.activity
            const detail = [it.platform ? humanize(it.platform) : '', causeText(it)].filter(Boolean).join(' \u00b7 ')
            return `<tr class="act-item-row" data-act-items="${U.escapeAttr(keyBase)}" ${hidden ? 'hidden' : ''}>
        <td class="act-name"><span class="act-item-name">${U.escapeHtml(name)}</span>${inlineDetail(detail)}</td>
        <td>${stateChip(it.state)}</td>
        <td class="act-num">${pointsCell(it.points, it.pointsKnown || it.state !== 'done', it.pointsKnown ? 0 : it.estimatedPoints)}</td>
        <td class="act-detail">${U.escapeHtml(detail)}</td>
      </tr>`
        })
        .join('')
}

function groupRow(g, day, email, expanded) {
    const key = `${email}|${day.day}|${g.id}`
    const open = expanded.has(key)
    const detail = groupDetail(g, day)
    const count = g.items.length > 1 ? `<span class="act-count">${g.items.length}</span>` : ''
    return `<tr class="act-row act-row--${(STATES[g.state] || STATES['n/a']).cls}">
      <td class="act-name"><button type="button" class="act-toggle" data-act-toggle="${U.escapeAttr(key)}" aria-expanded="${open}" title="${open ? '隐藏' : '显示'}条目"><i class="ph ph-caret-right" aria-hidden="true"></i><span>${U.escapeHtml(g.label)}</span>${count}</button>${inlineDetail(detail)}</td>
      <td>${stateChip(g.state)}</td>
      <td class="act-num">${pointsCell(g.points, g.pointsKnown, g.estimatedPoints)}</td>
      <td class="act-detail">${U.escapeHtml(detail)}</td>
    </tr>${itemRows(g, key, !open)}`
}

const QUIET_STATES = new Set(['unavailable', 'n/a'])

/** What a v4 day cannot show, tagged the way the config view tags v5-only options. */
function v5OnlyRow() {
    return `<tr class="act-row act-row--quiet">
      <td colspan="4"><span class="cfg-version-tag">仅限 v5</span>
        <span class="act-quiet-list">每日任务和更多活动分项 · 各活动状态 · 移动端搜索额度 · 搜索加成 · 余额估算</span></td>
    </tr>`
}

function quietRow(groups) {
    if (!groups.length) return ''
    return `<tr class="act-row act-row--quiet">
      <td colspan="4"><span class="act-state act-state--unavailable">未提供或不适用</span>
        <span class="act-quiet-list">${U.escapeHtml(groups.map(g => g.label).join(' \u00b7 '))}</span></td>
    </tr>`
}

function syntheticRows(day) {
    const rows = []
    if (day.punchcards && day.punchcards.length && !day.groups.some(g => g.id === 'punchcards')) {
        const complete = day.punchcards.every(c => c.done >= c.total)
        const text = punchcardText(day.punchcards)
        const pts = day.punchcards.reduce((s, c) => s + (c.points || 0), 0)
        rows.push(`<tr class="act-row act-row--${complete ? 'done' : 'pending'}">
      <td class="act-name"><span class="act-static">打卡任务</span>${inlineDetail(text)}</td>
      <td>${stateChip(complete ? 'done' : 'pending', complete ? '已完成' : '进行中')}</td>
      <td class="act-num">${pts > 0 ? pointsCell(pts, true) : '<span class="act-pts act-pts--zero">\u2013</span>'}</td>
      <td class="act-detail">${U.escapeHtml(text)}</td>
    </tr>`)
    }
    if (day.schema === 'v4' && day.earnable) {
        const e = day.earnable
        const bits = [
            ['桌面端搜索', e.browser],
            ['移动端搜索', e.mobile],
            ['应用', e.app]
        ]
            .filter(([, v]) => Number.isFinite(v))
            .map(([k, v]) => `${k} ${U.fmtNumber(v)}`)
        if (bits.length) {
            const text = bits.join(' \u00b7 ')
            rows.push(`<tr class="act-row">
      <td class="act-name"><span class="act-static">运行开始时可获得</span>${inlineDetail(text)}</td>
      <td><span class="act-state act-state--na">\u2014</span></td>
      <td class="act-num"><span class="act-pts act-pts--zero">\u2013</span></td>
      <td class="act-detail">${U.escapeHtml(text)}</td>
    </tr>`)
        }
    }
    const app = day.schema === 'v4' ? 0 : Number(day.earnable && day.earnable.app)
    if (app > 0) {
        rows.push(`<tr class="act-row act-row--pending">
      <td class="act-name"><span class="act-static">应用内活动</span>${inlineDetail(`${U.fmtNumber(app)} 积分可在移动应用中获得`)}</td>
      <td>${stateChip('pending', '未领取')}</td>
      <td class="act-num"><span class="act-pts act-pts--zero">\u2013</span></td>
      <td class="act-detail">${U.fmtNumber(app)} 积分可在移动应用中获得</td>
    </tr>`)
    }
    if (day.points.unattributed) {
        const est = day.points.estimatedUnattributed || 0
        const why =
            day.points.unattributed < 0
                ? `分类合计超出净增 ${U.fmtNumber(-day.points.unattributed)} 分`
                : `脚本未记录这些积分对应的活动${est > 0 ? `，其中约 ${U.fmtNumber(est)} 积分与上述未上报活动的余额变化相符` : '（例如打卡任务中的步骤）'}`
        rows.push(`<tr class="act-row act-row--unattributed">
      <td class="act-name"><span class="act-static">${day.points.unattributed < 0 ? '分类超额' : '待归类'}</span>${inlineDetail(why)}</td>
      <td><span class="act-state act-state--na">\u2014</span></td>
      <td class="act-num"><span class="act-pts">${U.fmtNumber(Math.abs(day.points.unattributed))}</span></td>
      <td class="act-detail">${U.escapeHtml(why)}</td>
    </tr>`)
    }
    return rows.join('')
}

function totals(day) {
    const p = day.points
    const delta = p.balanceStart != null && p.balanceEnd != null ? p.balanceEnd - p.balanceStart : null
    const diff = p.gained - p.attributed - p.unattributed
    const cell = (label, value, cls = '') => `<div class="act-total ${cls}"><dt>${label}</dt><dd>${value}</dd></div>`
    return `<dl class="act-totals">
      ${cell('脚本获得', U.fmtSigned(p.gained))}
      ${cell('已归类', U.fmtSigned(p.attributed))}
      ${cell(p.unattributed < 0 ? '分类超额' : '待归类', U.fmtNumber(Math.abs(p.unattributed)))}
      ${cell('积分余额', p.balanceEnd != null ? `${U.fmtNumber(p.balanceEnd)}${delta != null ? ` <span class="act-total-sub">(${U.fmtSigned(delta)})</span>` : ''}` : '\u2013')}
    </dl>${p.reconciled ? '' : `<p class="act-warn"><i class="ph ph-warning" aria-hidden="true"></i> 获得的积分与分类积分合计相差 ${U.fmtSigned(diff)}。</p>`}`
}

function streakBoard(day, now, isLatest) {
    if (day.schema === 'v4') return '<p class="act-empty">连击记录 <span class="cfg-version-tag">仅限 v5</span></p>'
    if (!day.streaks.length) return '<p class="act-empty">当天没有采集到连击数据。</p>'
    const own = Date.parse(day.resetAt)
    const resetAt = Number.isFinite(own) ? own : day.streaks.map(s => Date.parse(s.resetAt)).find(Number.isFinite)
    const resetLine =
        isLatest && resetAt && resetAt > now
            ? `<p class="act-reset">${U.fmtDuration((resetAt - now) / 1000)}后重置${day.resetAtSource === 'estimated' ? '（估算）' : ''}</p>`
            : ''
    return `<div class="act-streaks">${day.streaks
        .map(s => {
            const total = s.totalDays || 7
            const dots = Array.from({ length: total }, (_, i) => {
                const n = i + 1
                const done = n <= s.completedDays
                const today = done && n === s.completedDays && s.completedToday
                // Today's step, not yet completed. The script's currentDay is a 0-based
                // index (it equals completedDays - 1 once today's step is done).
                const next =
                    !done &&
                    !s.completedToday &&
                    s.isEnabled !== false &&
                    Number.isInteger(s.currentDay) &&
                    n === s.currentDay + 1
                const reward = Array.isArray(s.dailyPoints) ? s.dailyPoints[i] : null
                return `<li class="act-dot${done ? ' act-dot--done' : ''}${today ? ' act-dot--today' : ''}${next ? ' act-dot--next' : ''}" title="第 ${n} 天${reward != null ? ` \u00b7 ${reward} 积分` : ''}${next ? ' \u00b7 今日任务' : ''}">${reward != null ? U.escapeHtml(String(reward)) : ''}</li>`
            }).join('')
            return `<div class="act-streak">
        <div class="act-streak-head"><span>${U.escapeHtml(String(s.label || s.partner).replace(/ Streak$/, ''))}</span><span class="act-streak-count">${s.isEnabled === false ? '未启用' : `${s.completedDays}/${total}`}</span></div>
        <ol class="act-dots" aria-label="${U.escapeAttr(`${s.label}：第 ${s.completedDays} 天，共 ${total} 天`)}">${dots}</ol>
      </div>`
        })
        .join('')}</div>${resetLine}`
}

function facts(day) {
    const p = day.streakProtection
    const items = []
    if (p && p.streakCounter != null) items.push(['每日连击', `${U.fmtNumber(p.streakCounter)} 天`])
    if (p) items.push(['连击保护', p.enabled ? `已开启 · 剩余 ${p.remainingDays ?? '?'} 天` : '关闭'])
    if (p && p.updatedAt) items.push(['保护状态检查时间', U.fmtRelative(p.updatedAt)])
    if (day.level != null) items.push(['级别', `${day.level} 级`])
    if (!items.length) return ''
    return `<dl class="act-facts">${items
        .map(([k, v]) => `<div><dt>${U.escapeHtml(k)}</dt><dd>${U.escapeHtml(v)}</dd></div>`)
        .join('')}</dl>`
}

export function verdictText(day) {
    const v = day.verdict
    switch (v.state) {
        case 'complete':
            return '已完成'
        case 'complete-unverified':
            return `已完成 · ${v.unverified} 项无法验证`
        case 'attention':
            return `${v.attention} 项需处理`
        case 'pending':
            return `${v.pending} 项待处理`
        case 'not-run':
            return `未运行 · ${day.deferral ? day.deferral.label : '已跳过'}`
        case 'basic':
            return '简要视图 · v4'
        default:
            return ''
    }
}

const VERDICT_CLASS = {
    complete: 'done',
    'complete-unverified': 'unverified',
    attention: 'attention',
    pending: 'pending',
    'not-run': 'attention',
    basic: 'reported'
}

const unverifiedIcon = `<i class="ph ${STATES.unverified.icon}" aria-hidden="true"></i>`

// Collapsed (mobile) form of each verdict: [icon, short]. "已完成" is a check
// alone; "Complete \u00b7 4 unverifiable" is a check plus the unverified icon and
// 4; "Needs attention \u00b7 1" is a warning icon plus 1.
export function verdictChip(day) {
    const v = day.verdict
    const cls = VERDICT_CLASS[v.state] || 'na'
    const text = verdictText(day)
    const compact = {
        complete: [STATES.done.icon, ''],
        'complete-unverified': [STATES.done.icon, `${unverifiedIcon}${Number(v.unverified)}`],
        attention: [STATES.attention.icon, String(Number(v.attention))],
        pending: [STATES.pending.icon, String(Number(v.pending))],
        'not-run': ['ph-prohibit', ''],
        basic: [STATES.reported.icon, 'v4']
    }[v.state]
    if (!compact) return `<span class="act-state act-state--${cls}">${U.escapeHtml(text)}</span>`
    return compactChip(cls, text, compact[0], compact[1], false)
}

/** Amber chip for an account that has no v5 activity data yet. */
export function migrationChip(major) {
    return major === 4
        ? stateChip('pending', '下次运行后显示', 'ph-hourglass-medium', '')
        : stateChip('partial', '首次完整运行 v5 后完成迁移', 'ph-hourglass-medium', '')
}

/** Red chip when the latest run did not (fully) run the account. */
function deferralChip(day) {
    const d = day.deferral
    if (!d) return ''
    return stateChip(
        'attention',
        `${d.cutShort ? '运行提前结束' : '最近一次运行已跳过'} \u00b7 ${d.label}`,
        'ph-prohibit',
        ''
    )
}

/** What the collapsed "活动状态" line shows: the verdict, plus any deferral. */
export function summaryChips(day) {
    return verdictChip(day) + (day.deferral && day.verdict.state !== 'not-run' ? deferralChip(day) : '')
}

const notice = (kind, icon, title, text) =>
    `<div class="act-notice act-notice--${kind}" role="status"><i class="ph ${icon}" aria-hidden="true"></i><div><strong>${U.escapeHtml(title)}</strong>${text ? `<p>${U.escapeHtml(text)}</p>` : ''}</div></div>`

export function renderMigration(major) {
    if (major === 4)
        return notice(
            'info',
            'ph-info',
            '此账号下次运行后将显示简要视图。',
            'v4 显示各来源的积分、搜索积分明细及可获得的积分。v5 还提供各项活动的状态和连击记录。'
        )
    return notice(
        'warn',
        'ph-hourglass-medium',
        '此账号首次完整运行 v5 后将显示活动详情。',
        '此表所需的数据从 v5 开始记录。'
    )
}

export const renderLoading = (text = '正在加载活动…') => `<p class="act-empty">${U.escapeHtml(text)}</p>`

export function renderLoadError(message) {
    return notice('error', 'ph-warning-circle', '无法从脚本读取运行记录。', `原因：${message}。将自动重试。`)
}

function notRunNotice(day) {
    const d = day.deferral || { kind: 'skipped', label: '已跳过', reason: '' }
    const when = day.lastEndedAt ? ` 上次尝试：${U.fmtRelative(day.lastEndedAt)}。` : ''
    if (d.kind === 'bot-score')
        return notice(
            'error',
            'ph-prohibit',
            '账号未运行，机器人风险评分过高',
            `Microsoft 对此账号发出了机器人风险警告，脚本已跳过其全部活动。${when}`
        )
    return notice('error', 'ph-prohibit', `账号未运行：${d.label}`, `脚本上报：${d.reason}。${when}`)
}

export function pickDay(days, selected) {
    return days.find(d => d.day === selected) || days[0]
}

function dayLabel(d, index) {
    const label = U.localDateLabel(d.day, { weekday: 'short', month: 'short', day: 'numeric' })
    return `${label}${index === 0 ? '（最新）' : ''} \u00b7 ${U.fmtSigned(d.points.gained)}`
}

/**
 * @param {object[]} days      one account's days, newest first
 * @param {{email:string, selectedDay?:string, expanded:Set<string>, now?:number}} opts
 */
export function renderActivity(days, { email, selectedDay, expanded, now = Date.now() }) {
    const day = pickDay(days, selectedDay)
    const isLatest = day === days[0]
    const options = days
        .map(
            (d, i) =>
                `<option value="${U.escapeAttr(d.day)}" ${d === day ? 'selected' : ''}>${U.escapeHtml(dayLabel(d, i))}</option>`
        )
        .join('')
    const rows =
        day.groups
            .filter(g => !QUIET_STATES.has(g.state))
            .map(g => groupRow(g, day, email, expanded))
            .join('') +
        syntheticRows(day) +
        quietRow(day.groups.filter(g => QUIET_STATES.has(g.state))) +
        (day.schema === 'v4' ? v5OnlyRow() : '')

    const grid = `<div class="act-grid">
      <section class="act-card" aria-label="积分明细">
        <h3 class="act-card-title">积分明细</h3>
        <div class="act-table-wrap">
          <table class="act-table">
            <thead><tr><th scope="col">活动</th><th scope="col">状态</th><th scope="col" class="act-num">积分</th><th scope="col">详情</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        ${totals(day)}
      </section>
      <section class="act-card" aria-label="连击与进度">
        <h3 class="act-card-title">连击与进度</h3>
        ${streakBoard(day, now, isLatest)}
        ${facts(day)}
      </section>
    </div>`

    return `<div class="act-panel">
    <div class="act-head">
      <span class="act-head-chips">${day.verdict.state === 'not-run' ? '' : deferralChip(day)}</span>
      <label class="act-day"><span class="act-day-label">日期</span>
        <select class="act-day-select" data-act-day-select="${U.escapeAttr(email)}" aria-label="积分统计日期">${options}</select>
      </label>
    </div>
    ${day.verdict.state === 'not-run' ? notRunNotice(day) : grid}
  </div>`
}
