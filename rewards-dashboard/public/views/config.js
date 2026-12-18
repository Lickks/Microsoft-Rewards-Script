import * as U from '../util.js'
import { api } from '../api.js'
import { findGoal, withGoal, goalAction, goalButtonLabel } from '../pointsGoal.js'

const REDACTED = '***REDACTED***'

let rootEl = null
let loaded = null // the config exactly as the API returned it
let browserChannels = []
let drift = null // { addedKeys, upToDate } from GET /api/config/diff, or null if unknown
let scriptVersion = null
let editorBaseline = ''
let pendingWrites = 0
let configLoadSequence = 0

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)

// Labels and descriptions for known boolean settings. Additional fields
// from the script appear under 其他设置 using their configuration key.
const TOGGLE_GROUPS = [
    {
        title: '常规',
        fields: {
            headless: {
                label: '无头浏览器',
                desc: '在后台运行浏览器，隐藏浏览器窗口'
            },
            continueOnBotWarning: {
                label: '遇到机器人警告时继续',
                desc: '脚本收到机器人警告后继续运行',
                v5Only: true
            },
            contintueOnBotWarning: {
                label: '遇到机器人警告时继续（旧配置项）',
                desc: '脚本收到机器人警告后继续运行',
                v4Only: true
            },
            errorDiagnostics: {
                label: '错误诊断',
                desc: '将错误及未知登录页面的诊断文件保存到 diagnostics/'
            },
            ensureStreakProtection: {
                label: '保持连击保护',
                desc: '确保连击保护处于开启状态'
            },
            autoClaimPunchcardRewards: {
                label: '自动领取打卡任务奖励',
                desc: '自动领取已完成打卡任务的奖励'
            },
            skipNonPointTasks: {
                label: '跳过无积分任务',
                desc: '跳过无法赚取积分的任务'
            },
            searchOnBingLocalQueries: {
                label: 'ExploreOnBing 使用本地搜索词',
                desc: '使用本地搜索词列表完成 ExploreOnBing'
            }
        }
    },
    {
        title: '自动任务',
        fields: {
            'workers.doDailySet': {
                label: '每日任务',
                desc: '完成每日任务'
            },
            'workers.doClaimBonusPoints': {
                label: '领取奖励积分',
                desc: '领取奖励积分'
            },
            'workers.doMorePromotions': {
                label: '更多活动',
                desc: '完成「更多活动」'
            },
            'workers.doPunchCards': {
                label: '打卡任务',
                desc: '完成打卡任务'
            },
            'workers.doAppPromotions': {
                label: '应用内活动',
                desc: '完成应用内活动'
            },
            'workers.doDesktopSearch': {
                label: '桌面端搜索',
                desc: '完成桌面端搜索任务'
            },
            'workers.doMobileSearch': {
                label: '移动端搜索',
                desc: '完成移动端搜索任务'
            },
            'workers.doBonusSearches': {
                label: '额外搜索',
                desc: '达到普通搜索积分上限后继续执行额外搜索'
            },
            'workers.doDailyCheckIn': {
                label: '每日签到',
                desc: '完成每日签到'
            },
            'workers.doReadToEarn': {
                label: '阅读赚积分',
                desc: '完成阅读赚积分任务'
            },
            'workers.doActivateSearchPerk': {
                label: '激活搜索加成',
                desc: '完成每日任务后激活可用的搜索积分加成'
            },
            'workers.doVisualSearch': {
                label: '视觉搜索',
                desc: '激活视觉搜索连击并执行视觉搜索'
            }
        }
    },
    {
        title: '活动',
        fields: {
            'activities.urlReward': {
                label: '链接奖励',
                desc: '完成链接奖励活动'
            },
            'activities.searchOnBing': {
                label: 'ExploreOnBing',
                desc: '完成 ExploreOnBing 活动'
            }
        }
    },
    {
        title: '搜索设置',
        fields: {
            'searchSettings.scrollRandomResults': {
                label: '随机滚动搜索结果',
                desc: '在搜索结果页随机滚动'
            },
            'searchSettings.clickRandomResults': {
                label: '随机点击搜索结果',
                desc: '随机点击结果中的链接'
            },
            'searchSettings.runOnZeroPoints': {
                label: '积分用完后继续搜索',
                desc: '可获得的搜索积分为零时仍执行搜索'
            },
            'searchSettings.useAccountLocale': {
                label: '使用账号的地区和语言',
                desc: '根据各账号的地区和语言生成搜索词',
                v5Only: true
            },
            'searchSettings.parallelSearching': {
                label: '并行搜索',
                desc: '同时执行多个搜索任务'
            },
            'searchSettings.clusterSearch': {
                label: '主题搜索',
                desc: '用 Bing 搜索建议扩展每个搜索主题'
            }
        }
    },
    {
        title: '实验功能',
        fields: {
            'experimental.apiSearch': {
                label: 'API 搜索',
                desc: '通过 HTTP 执行 Bing 搜索',
                v4Only: true
            },
            'experimental.apiSearchOnBing': {
                label: '通过 API 完成 ExploreOnBing',
                desc: '通过 HTTP 完成 ExploreOnBing 活动',
                v4Only: true
            },
            'experimental.blockMedia': {
                label: '屏蔽媒体资源',
                desc: '屏蔽浏览器的图片和媒体请求以减少流量'
            },
            'experimental.edgeBrowsing': {
                label: 'Edge 浏览',
                desc: '通过后台 HTTP 任务上报 30 分钟 Edge 浏览活动'
            },
            'experimental.browserSearchApiReport': {
                label: '浏览器搜索 API 上报',
                desc: '完成浏览器搜索后，为每个账号执行一次实验性 API 搜索',
                v5Only: true
            }
        }
    },
    {
        title: '日志设置',
        fields: {
            debugLogs: {
                label: '调试日志',
                desc: '记录调试日志'
            },
            'consoleLogFilter.enabled': {
                label: '控制台日志过滤',
                desc: '开启控制台日志过滤'
            }
        }
    },
    {
        title: '代理',
        fields: {
            'proxy.queryEngine': {
                label: '搜索词来源使用代理',
                desc: '搜索词来源使用代理'
            },
            'proxy.ignoreCertificateErrors': {
                label: '忽略证书错误',
                desc: '使用拦截代理时关闭浏览器的 TLS 证书校验'
            }
        }
    },
    {
        title: 'Webhook 通知',
        fields: {
            'webhook.discord.enabled': {
                label: 'Discord Webhook',
                desc: '启用 Discord 通知'
            },
            'webhook.telegram.enabled': {
                label: 'Telegram Webhook',
                desc: '启用 Telegram 通知'
            },
            'webhook.ntfy.enabled': {
                label: 'ntfy Webhook',
                desc: '启用 ntfy 通知'
            },
            'webhook.webhookLogFilter.enabled': {
                label: 'Webhook 日志过滤',
                desc: '开启 Webhook 通知日志过滤'
            }
        }
    }
]

const TOGGLE_META = {}
for (const group of TOGGLE_GROUPS) {
    for (const [path, meta] of Object.entries(group.fields)) {
        TOGGLE_META[path] = { ...meta, group: group.title }
    }
}
const OTHER_GROUP_TITLE = '其他设置'
const TOGGLE_GROUP_ORDER = [...TOGGLE_GROUPS.map(g => g.title), OTHER_GROUP_TITLE]

function majorVersion() {
    const match = /^v?(\d+)/i.exec(String(scriptVersion || ''))
    return match ? Number(match[1]) : null
}

function compatibilityLabel(def) {
    if (def?.v5Only) return '仅限 v5'
    if (def?.v4Only) return '仅限 v4'
    return ''
}

function isVersionDisabled(def) {
    const major = majorVersion()
    if (major == null) return Boolean(def?.v5Only || def?.v4Only)
    return Boolean((def?.v5Only && major < 5) || (def?.v4Only && major >= 5))
}

function compatibilityBadge(def) {
    const label = compatibilityLabel(def)
    return label ? `<span class="cfg-version-tag">${label}</span>` : ''
}

// Non-boolean settings a human would actually want a real control for
// (text/number/select/tag-list), grouped the same way as TOGGLE_GROUPS.
// Unlike the toggles, this list is NOT auto-discovered from config.json -
// each field needs a specific input type (a duration string isn't the same
// UI as a webhook URL isn't the same UI as a keyword list), so it's
// maintained alongside the toggle descriptions.
const FIELD_GROUPS = [
    {
        title: '常规',
        fields: {
            browserChannel: {
                kind: 'select',
                label: '浏览器引擎',
                desc: '保存后在下次运行或会话核验时生效。Obscura 始终在后台运行。',
                options: [
                    { value: 'chromium', label: 'Chromium' },
                    { value: 'obscura', label: 'Obscura（实验性）' },
                    { value: 'msedge', label: 'Microsoft Edge' }
                ],
                defaultValue: 'chromium'
            },
            sessionPath: {
                kind: 'text',
                label: '会话路径',
                desc: '保存浏览器会话的目录',
                placeholder: 'sessions'
            },
            rewardsMode: {
                kind: 'select',
                label: '积分任务模式',
                desc: '浏览器模式通过网页控件完成任务，先处理 /earn 页面，再处理弹出面板中的活动。API 模式登录后保存桌面端和移动端 Cookie 并关闭浏览器，之后通过 HTTP 完成视觉搜索等任务。',
                options: [
                    { value: 'api', label: 'API' },
                    { value: 'browser', label: '浏览器' }
                ],
                v5Only: true
            },
            clusters: {
                kind: 'number',
                label: '并行分组数',
                desc: '并行运行的账号分组数量',
                min: 0,
                step: 1,
                placeholder: '1'
            },
            globalTimeout: {
                kind: 'text',
                label: '全局超时',
                desc: '各项操作的超时时间',
                placeholder: '30sec'
            },
            accountDelay: {
                kind: 'delay',
                label: '账号间等待时间',
                min: {
                    path: 'accountDelay.min',
                    desc: '启动下一个已配置账号前的最短等待时间',
                    placeholder: '1min'
                },
                max: {
                    path: 'accountDelay.max',
                    desc: '启动下一个已配置账号前的最长等待时间',
                    placeholder: '3min'
                }
            },
            taskDelay: {
                kind: 'delay',
                label: '任务间等待时间',
                v5Only: true,
                min: {
                    path: 'taskDelay.min',
                    desc: '同一平台开始下一项任务前的最短等待时间',
                    placeholder: '15sec'
                },
                max: {
                    path: 'taskDelay.max',
                    desc: '同一平台开始下一项任务前的最长等待时间',
                    placeholder: '30sec'
                }
            }
        }
    },
    {
        title: '搜索设置',
        fields: {
            'searchSettings.maxBonusSearches': {
                kind: 'number',
                label: '额外搜索次数上限',
                desc: '启用额外搜索后，每次运行允许执行的额外搜索次数',
                min: 0,
                step: 1,
                placeholder: '110'
            },
            'searchSettings.maxSearchOnBingAttempts': {
                kind: 'number',
                label: 'ExploreOnBing 尝试次数上限',
                desc: '单个 ExploreOnBing 活动最多尝试多少个未用过的搜索词',
                min: 1,
                step: 1,
                placeholder: '3',
                v5Only: true
            },
            'searchSettings.searchResultVisitTime': {
                kind: 'text',
                label: '搜索结果停留时间',
                desc: '访问每条搜索结果的停留时间',
                placeholder: '10sec'
            },
            'searchSettings.searchDelay': {
                kind: 'delay',
                label: '搜索间隔',
                min: {
                    path: 'searchSettings.searchDelay.min',
                    desc: '两次搜索之间的最短等待时间',
                    placeholder: '30sec'
                },
                max: {
                    path: 'searchSettings.searchDelay.max',
                    desc: '两次搜索之间的最长等待时间',
                    placeholder: '1min'
                }
            },
            'searchSettings.readDelay': {
                kind: 'delay',
                label: '阅读等待时间',
                min: {
                    path: 'searchSettings.readDelay.min',
                    desc: '阅读任务的最短等待时间',
                    placeholder: '30sec'
                },
                max: {
                    path: 'searchSettings.readDelay.max',
                    desc: '阅读任务的最长等待时间',
                    placeholder: '1min'
                }
            },
            'searchSettings.queryEngines': {
                kind: 'tags',
                label: '搜索词来源',
                desc: '用于生成搜索词池的来源',
                placeholder: '例如google, rss.bbc',
                hint: '可用来源包括 china、google、wikipedia、wikirandom、hackernews、reddit、local，以及 rss.<source>（如 rss.bbc、rss.googleNews）。'
            }
        }
    },
    {
        title: '日志设置',
        fields: {
            'consoleLogFilter.mode': {
                kind: 'select',
                label: '控制台日志过滤模式',
                desc: '选择白名单或黑名单模式',
                options: [
                    { value: 'whitelist', label: '白名单' },
                    { value: 'blacklist', label: '黑名单' }
                ]
            },
            'consoleLogFilter.levels': {
                kind: 'tags',
                label: '控制台日志过滤级别',
                desc: '用于过滤的日志级别',
                placeholder: '例如error, warn',
                suggestions: ['error', 'warn', 'info', 'debug']
            },
            'consoleLogFilter.keywords': {
                kind: 'tags',
                label: '控制台日志过滤关键词',
                desc: '用于过滤的关键词',
                placeholder: '例如starting account'
            },
            'consoleLogFilter.regexPatterns': {
                kind: 'tags',
                label: '控制台日志过滤正则表达式',
                desc: '用于过滤的正则表达式',
                placeholder: '例如^Error:',
                mono: true
            }
        }
    },
    {
        title: 'Webhook 通知',
        fields: {
            'webhook.discord.url': {
                kind: 'text',
                label: 'Discord Webhook 地址',
                desc: 'Discord Webhook 地址',
                placeholder: 'https://discord.com/api/webhooks/...'
            },
            'webhook.telegram.botToken': {
                kind: 'text',
                label: 'Telegram 机器人令牌',
                desc: 'Telegram 机器人令牌'
            },
            'webhook.telegram.chatId': {
                kind: 'text',
                label: 'Telegram 聊天 ID',
                desc: 'Telegram 聊天 ID'
            },
            'webhook.ntfy.url': {
                kind: 'text',
                label: 'ntfy 服务器地址',
                desc: 'ntfy 服务器地址'
            },
            'webhook.ntfy.topic': {
                kind: 'text',
                label: 'ntfy 主题',
                desc: 'ntfy 主题'
            },
            'webhook.ntfy.token': {
                kind: 'text',
                label: 'ntfy 认证令牌',
                desc: '用于访问 ntfy 的认证令牌'
            },
            'webhook.ntfy.title': {
                kind: 'text',
                label: 'ntfy 通知标题',
                desc: '通知标题',
                placeholder: 'Microsoft-Rewards-Script'
            },
            'webhook.ntfy.tags': {
                kind: 'tags',
                label: 'ntfy 标签',
                desc: '通知标签',
                placeholder: '例如bot, notify'
            },
            'webhook.ntfy.priority': {
                kind: 'select',
                label: 'ntfy 优先级',
                desc: '通知优先级（1 至 5）',
                numeric: true,
                options: [
                    { value: '1', label: '1（最低）' },
                    { value: '2', label: '2（低）' },
                    { value: '3', label: '3（默认）' },
                    { value: '4', label: '4（高）' },
                    { value: '5', label: '5（最高）' }
                ]
            },
            'webhook.webhookLogFilter.mode': {
                kind: 'select',
                label: 'Webhook 过滤模式',
                desc: '选择白名单或黑名单模式',
                options: [
                    { value: 'whitelist', label: '白名单' },
                    { value: 'blacklist', label: '黑名单' }
                ]
            },
            'webhook.webhookLogFilter.levels': {
                kind: 'tags',
                label: 'Webhook 日志级别',
                desc: '允许发送的日志级别',
                placeholder: '例如error, warn',
                suggestions: ['error', 'warn', 'info', 'debug']
            },
            'webhook.webhookLogFilter.keywords': {
                kind: 'tags',
                label: 'Webhook 过滤关键词',
                desc: '用于过滤的关键词',
                placeholder: '例如starting account'
            },
            'webhook.webhookLogFilter.regexPatterns': {
                kind: 'tags',
                label: 'Webhook 过滤正则表达式',
                desc: '用于过滤的正则表达式',
                placeholder: '例如^Error:',
                mono: true
            }
        }
    }
]

// Looked up by group title when rendering the combined toggles+fields
// section, so each group's card can render its fields (if any) right under
// its toggles (if any) - see renderSettings().
const FIELD_GROUPS_BY_TITLE = new Map(FIELD_GROUPS.map(g => [g.title, g.fields]))

// The exact filter the bot's own maintainer uses for push-notification
// webhooks (ntfy, and equally relevant to Discord/Telegram): without it,
// every log line - including debug noise - goes out as a notification.
const RECOMMENDED_WEBHOOK_FILTER = {
    webhook: {
        webhookLogFilter: {
            enabled: true,
            mode: 'whitelist',
            levels: [],
            keywords: ['starting account', 'select number', 'collected'],
            regexPatterns: []
        }
    }
}

function deepDiff(base, next) {
    const out = {}
    for (const [k, v] of Object.entries(next)) {
        const b = isPlainObject(base) ? base[k] : undefined
        if (isPlainObject(v) && isPlainObject(b)) {
            const sub = deepDiff(b, v)
            if (Object.keys(sub).length) out[k] = sub
        } else if (JSON.stringify(v) !== JSON.stringify(b)) {
            out[k] = v
        }
    }
    return out
}

function booleanPaths(obj, prefix = '') {
    let out = []
    for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k
        if (typeof v === 'boolean') out.push({ path, value: v })
        else if (isPlainObject(v)) out = out.concat(booleanPaths(v, path))
    }
    return out
}

function nest(path, value) {
    const parts = path.split('.')
    const root = {}
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
        node[parts[i]] = {}
        node = node[parts[i]]
    }
    node[parts[parts.length - 1]] = value
    return root
}

function setDeep(obj, path, value) {
    const parts = path.split('.')
    let node = obj
    for (let i = 0; i < parts.length - 1; i++) node = node[parts[i]]
    node[parts[parts.length - 1]] = value
}

function getDeep(obj, path) {
    let node = obj
    for (const key of path.split('.')) {
        if (node == null) return undefined
        node = node[key]
    }
    return node
}

// Same shape as configEditor.js's server-side deepMerge (objects merge key
// by key, arrays/scalars replace wholesale) - used to fold a just-saved
// patch into the in-memory `loaded` config without a full re-fetch. No
// __proto__ guard here since these patches are always ones we built
// ourselves from known field paths, never parsed from outside input.
function localMerge(base, patch) {
    if (!isPlainObject(patch)) return patch
    const out = { ...(isPlainObject(base) ? base : {}) }
    for (const [k, v] of Object.entries(patch)) {
        out[k] = isPlainObject(v) ? localMerge(out[k], v) : v
    }
    return out
}

// Folds a successful save's patch into `loaded` and refreshes the combined
// toggles+fields section plus the raw JSON editor. Used by every control in
// that section (toggle switches, text/select/tag fields, the recommended-
// filter tip) - a single rebuild keeps all of it consistent, e.g. flipping
// "Webhook 日志过滤" on via the tip button correctly checks that same
// toggle switch too, since they're now rendered from the same pass.
function afterSave(patch) {
    loaded = localMerge(loaded, patch)
    renderSettings()
    editorBaseline = U.$('#cfgEditor', rootEl).value = JSON.stringify(loaded, null, 2)
}

function hasRawEdits() {
    return Boolean(loaded && U.$('#cfgEditor', rootEl)?.value !== editorBaseline)
}

function showNotice(id, message, kind = 'warn') {
    const el = U.$(`#${id}`, rootEl)
    el.hidden = !message
    el.className = `notice notice--${kind}`
    el.innerHTML = message || ''
}

// Combines a field's description with its raw config path into one native
// tooltip string (description on the first line, path on the second) so
// hovering still surfaces both pieces of info now that neither is shown
// as visible on-page text.
function fieldTooltip(path, desc) {
    return desc ? `${desc}\n${path}` : path
}

function settingHelpHtml(path, label, desc, meta = null, className = '') {
    const helpId = `cfg-help-${path.replace(/[^a-zA-Z0-9]/g, '-')}`
    const labelHtml = `${U.escapeHtml(label)}${compatibilityBadge(meta)}`
    if (!desc) return `<span class="cfg-help-label">${labelHtml}</span>`
    return `
        <button type="button" class="cfg-help-toggle ${className}" data-toggle-help aria-expanded="false" aria-controls="${helpId}" title="查看设置说明">
            <span class="cfg-help-label">${labelHtml}</span>
            <i class="ph ph-info" aria-hidden="true"></i>
        </button>
        <p class="cfg-help-description" id="${helpId}" hidden>${U.escapeHtml(desc)}</p>`
}

function switchHtml(b) {
    const meta = TOGGLE_META[b.path]
    const label = meta?.label || b.path
    const desc = meta?.desc || ''
    const disabled = isVersionDisabled(meta)
    return `
        <div class="switch${disabled ? ' switch-disabled' : ''}">
            <input type="checkbox" data-path="${U.escapeAttr(b.path)}" aria-label="${U.escapeAttr(label)}" ${b.value ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
            ${settingHelpHtml(b.path, label, desc, meta, 'switch-help')}
        </div>`
}

function renderSettings() {
    const host = U.$('#cfgSettings', rootEl)
    if (!host) return

    // Group booleans in TOGGLE_GROUP_ORDER order; anything unrecognized falls
    // into a trailing "其他设置" group rather than being dropped.
    const bools = booleanPaths(loaded)
    const discovered = new Set(bools.map(item => item.path))
    for (const [path, def] of Object.entries(TOGGLE_META)) {
        if (def.v5Only && !discovered.has(path)) {
            bools.push({ path, value: false })
        }
    }
    const togglesByGroup = new Map()
    for (const b of bools) {
        const groupTitle = TOGGLE_META[b.path]?.group || OTHER_GROUP_TITLE
        if (!togglesByGroup.has(groupTitle)) togglesByGroup.set(groupTitle, [])
        togglesByGroup.get(groupTitle).push(b)
    }

    // TOGGLE_GROUP_ORDER already lists every group that can have detail
    // fields too (Core/Search settings/Logging/Webhooks are a subset of it),
    // so it's the single source of truth for section order - toggles for a
    // group render first, its detail fields render underneath, in the same
    // card, so e.g. "Webhook 日志过滤" (the enable toggle) sits directly
    // above the filter's mode/levels/keywords fields it controls.
    host.innerHTML = TOGGLE_GROUP_ORDER.filter(title => togglesByGroup.has(title) || FIELD_GROUPS_BY_TITLE.has(title))
        .map(title => {
            const toggles = togglesByGroup.get(title) || []
            const fields = FIELD_GROUPS_BY_TITLE.get(title)
            return `
        <div class="acc-detail-group">
            <h3 class="acc-detail-group-title">${U.escapeHtml(title)}</h3>
            ${toggles.length ? `<div class="switch-grid">${toggles.map(switchHtml).join('')}</div>` : ''}
            ${title === 'Webhook 通知' ? webhookFilterTipHtml() + pointsGoalHtml() : ''}
            ${
                fields
                    ? `<div class="field-grid">${Object.entries(fields)
                          .map(([path, def]) => fieldHtml(path, def))
                          .join('')}</div>`
                    : ''
            }
        </div>`
        })
        .join('')

    bindToggleEvents(host)
    bindFieldEvents(host)
}

function bindToggleEvents(host) {
    host.querySelectorAll('button[data-toggle-help]').forEach(button =>
        button.addEventListener('click', () => {
            const expanded = button.getAttribute('aria-expanded') === 'true'
            button.setAttribute('aria-expanded', String(!expanded))
            button.nextElementSibling.hidden = expanded
            button.title = expanded ? '查看设置说明' : '隐藏设置说明'
        })
    )

    host.querySelectorAll('input[type="checkbox"][data-path]').forEach(input =>
        input.addEventListener('change', async () => {
            const path = input.dataset.path
            const value = input.checked
            input.disabled = true
            try {
                await save(nest(path, value), `${path} \u2192 ${value}`)
                afterSave(nest(path, value)) // rebuilds the whole section from the new state
            } catch {
                input.checked = !value // roll the switch back; save() already explained why
                input.disabled = false
            }
        })
    )
}

function listId(path) {
    return `dl-${path.replace(/[^a-zA-Z0-9]/g, '-')}`
}

function textFieldHtml(path, def) {
    const type = def.kind === 'number' ? 'number' : 'text'
    const raw = getDeep(loaded, path)
    const locked = typeof raw === 'string' && raw === REDACTED
    const disabled = locked || isVersionDisabled(def)
    const value = locked ? '' : (raw ?? '')
    const inputId = `cfg-input-${path.replace(/[^a-zA-Z0-9]/g, '-')}`
    const placeholder = locked ? '已隐藏，请开启上方的「显示敏感信息」后编辑' : def.placeholder || ''
    return `
        <div class="field field-item">
            ${settingHelpHtml(path, def.label, def.desc, def)}
            <input id="${inputId}" class="input" type="${type}" data-path="${U.escapeAttr(path)}" aria-label="${U.escapeAttr(def.label)}"
                value="${U.escapeAttr(String(value))}"
                placeholder="${U.escapeAttr(placeholder)}"
                ${disabled ? 'disabled' : ''}
                ${def.min != null ? `min="${def.min}"` : ''}
                ${def.step != null ? `step="${def.step}"` : ''}>
            ${locked ? '<span class="field-locked">\uD83D\uDD12 开启「显示敏感信息」后可查看</span>' : ''}
        </div>`
}

function selectFieldHtml(path, def) {
    const raw = getDeep(loaded, path) ?? def.defaultValue
    const current = raw == null ? '' : String(raw)
    const disabled = isVersionDisabled(def)
    const inputId = `cfg-input-${path.replace(/[^a-zA-Z0-9]/g, '-')}`
    return `
        <div class="field field-item">
            ${settingHelpHtml(path, def.label, def.desc, def)}
            <select id="${inputId}" class="input" data-path="${U.escapeAttr(path)}" aria-label="${U.escapeAttr(def.label)}" ${disabled ? 'disabled' : ''} ${def.numeric ? 'data-numeric="1"' : ''}>
                ${def.options
                    .map(
                        o =>
                            `<option value="${U.escapeAttr(o.value)}" ${String(o.value) === current ? 'selected' : ''}>${U.escapeHtml(o.label)}</option>`
                    )
                    .join('')}
            </select>
          </div>`
}

function tagsFieldHtml(path, def) {
    const raw = getDeep(loaded, path)
    const items = Array.isArray(raw) ? raw : []
    const dlId = def.suggestions ? listId(path) : null
    return `
        <div class="field field-item field-tags" data-tags-path="${U.escapeAttr(path)}">
            ${settingHelpHtml(path, def.label, def.desc, def)}
            <div class="tag-chips">
                ${items
                    .map(
                        (item, i) => `
                    <span class="tag-chip${def.mono ? ' tag-chip--mono' : ''}">
                        <span class="tag-chip-text">${U.escapeHtml(String(item))}</span>
                        <button type="button" class="tag-chip-remove" data-tag-remove="${i}" aria-label="移除 ${U.escapeAttr(String(item))}">&times;</button>
                    </span>`
                    )
                    .join('')}
                ${!items.length ? '<span class="empty-note tag-empty">尚未设置</span>' : ''}
            </div>
            <div class="tag-add">
                <input class="input tag-add-input" type="text" aria-label="添加 ${U.escapeAttr(def.label)}" placeholder="${U.escapeAttr(def.placeholder || '添加值…')}" ${dlId ? `list="${dlId}"` : ''}>
                <button type="button" class="btn btn-small tag-add-btn">添加</button>
            </div>
            ${dlId ? `<datalist id="${dlId}">${def.suggestions.map(s => `<option value="${U.escapeAttr(s)}">`).join('')}</datalist>` : ''}
            ${def.hint ? `<span class="field-hint">${U.escapeHtml(def.hint)}</span>` : ''}
        </div>`
}

function delaySubFieldHtml(groupLabel, subLabel, sub, def = null) {
    const value = getDeep(loaded, sub.path)
    const inputId = `cfg-input-${sub.path.replace(/[^a-zA-Z0-9]/g, '-')}`
    const label = `${groupLabel} \u2014 ${subLabel}`
    const disabled = isVersionDisabled(def)
    return `
        <div class="field field-item">
            ${settingHelpHtml(sub.path, label, sub.desc, def)}
            <input id="${inputId}" class="input" type="text" data-path="${U.escapeAttr(sub.path)}" aria-label="${U.escapeAttr(label)}" ${disabled ? 'disabled' : ''}
                value="${U.escapeAttr(value ?? '')}" placeholder="${U.escapeAttr(sub.placeholder || '')}">
        </div>`
}

function fieldHtml(path, def) {
    if (path === 'browserChannel') {
        const options = def.options.filter(option => browserChannels.includes(option.value))
        return options.length ? selectFieldHtml(path, { ...def, options }) : ''
    }
    switch (def.kind) {
        case 'text':
        case 'number':
            return textFieldHtml(path, def)
        case 'select':
            return selectFieldHtml(path, def)
        case 'tags':
            return tagsFieldHtml(path, def)
        case 'delay':
            return (
                delaySubFieldHtml(def.label, '最短', def.min, def) + delaySubFieldHtml(def.label, '最长', def.max, def)
            )
        default:
            return ''
    }
}

function webhookFilterTipHtml() {
    return `
        <p class="notice notice--info cfg-tip">
            启用 ntfy 等推送后，默认每行日志都会发送通知。开启 <strong>Webhook 日志过滤</strong>并应用推荐规则后，只推送账号启动、双重验证码和运行结果。可在下方调整白名单关键词。
            <span class="notice-actions">
                <button type="button" id="cfgWebhookFilterTipBtn" class="btn btn-primary btn-small">应用推荐过滤规则</button>
                <span class="notice-sub">白名单 · starting account、select number、collected</span>
            </span>
        </p>`
}

const GOAL_FILTER_PATH = 'webhook.webhookLogFilter'

function pointsGoalHtml() {
    const filter = getDeep(loaded, GOAL_FILTER_PATH) || {}
    const current = findGoal(filter.regexPatterns)
    const blacklist = filter.mode === 'blacklist'
    let status = ''
    if (blacklist) {
        status =
            'Webhook 过滤当前使用<strong>黑名单</strong>模式，匹配的日志不会发送。切换到白名单模式即可设置目标提醒。'
    } else if (current && filter.enabled === false) {
        status =
            '目标已保存。<strong>Webhook 日志过滤</strong>处于关闭状态，目前会发送所有日志。开启过滤可按规则发送提醒。'
    } else if (current) {
        status = `当账号运行结束时的积分余额达到 <strong>${U.fmtNumber(current.goal)}</strong>，就会发送提醒。`
    }
    return `
        <div class="notice notice--info cfg-tip">
            <strong>积分目标提醒</strong>
            每次账号运行结束后检查积分余额。达到或超过目标时发送提醒。兑换后可提高或清除目标。
            <span class="notice-actions">
                <input id="cfgGoalInput" class="input cfg-goal-input" type="number" inputmode="numeric" min="1" step="1"
                    aria-label="积分目标" placeholder="例如 6500" value="${current ? current.goal : ''}" ${blacklist ? 'disabled' : ''}>
                <button type="button" id="cfgGoalSave" class="btn btn-primary btn-small" ${blacklist ? 'disabled' : ''}>${current ? '更新目标' : '设置目标'}</button>
                ${current ? '<button type="button" id="cfgGoalClear" class="btn btn-small">清空</button>' : ''}
                ${status ? `<span class="notice-sub">${status}</span>` : ''}
            </span>
        </div>`
}

async function commitGoal(goal) {
    const filter = getDeep(loaded, GOAL_FILTER_PATH) || {}
    const patterns = withGoal(filter.regexPatterns, goal)
    const patch = nest(`${GOAL_FILTER_PATH}.regexPatterns`, patterns)
    await save(patch, goal == null ? '已清除积分目标' : `积分目标 → ${U.fmtNumber(goal)}`)
    afterSave(patch)
}

function bindFieldEvents(host) {
    host.querySelectorAll('input.input[data-path]').forEach(input => {
        if (input.disabled) return // locked/redacted - nothing to bind
        const path = input.dataset.path
        const isNumber = input.type === 'number'
        const original = input.value

        const commit = async () => {
            const next = input.value.trim()
            if (next === original.trim()) return
            if (next === '') {
                input.value = original
                return
            }
            const value = isNumber ? Number(next) : next
            if (isNumber && Number.isNaN(value)) {
                U.toast('请输入有效数字。', 'error')
                input.value = original
                return
            }
            input.disabled = true
            try {
                await save(nest(path, value), `${path} \u2192 ${value}`)
                afterSave(nest(path, value))
            } catch {
                input.value = original // save() already explained why
            } finally {
                input.disabled = false
            }
        }

        input.addEventListener('blur', commit)
        input.addEventListener('keydown', e => {
            if (e.key === 'Enter') input.blur()
        })
    })

    host.querySelectorAll('select.input[data-path]').forEach(select => {
        const path = select.dataset.path
        const numeric = select.dataset.numeric === '1'
        select.addEventListener('change', async () => {
            const raw = select.value
            const value = numeric ? Number(raw) : raw
            select.disabled = true
            try {
                await save(nest(path, value), `${path} \u2192 ${value}`)
                afterSave(nest(path, value))
            } catch {
                select.value = Array.from(select.options).find(option => option.defaultSelected)?.value ?? ''
            } finally {
                select.disabled = false
            }
        })
    })

    host.querySelectorAll('[data-tags-path]').forEach(wrap => {
        const path = wrap.dataset.tagsPath
        const controls = () => wrap.querySelectorAll('input,button')

        const commitTags = async nextItems => {
            controls().forEach(el => (el.disabled = true))
            try {
                await save(
                    nest(path, nextItems),
                    `${path} \u2192 ${nextItems.length} item${nextItems.length === 1 ? '' : 's'}`
                )
                afterSave(nest(path, nextItems)) // re-renders this field with the new list
            } catch {
                controls().forEach(el => (el.disabled = false)) // save() already explained why
            }
        }

        wrap.querySelectorAll('[data-tag-remove]').forEach(btn => {
            btn.addEventListener('click', () => {
                const idx = Number(btn.dataset.tagRemove)
                const items = Array.isArray(getDeep(loaded, path)) ? [...getDeep(loaded, path)] : []
                items.splice(idx, 1)
                commitTags(items)
            })
        })

        const input = wrap.querySelector('.tag-add-input')
        const addBtn = wrap.querySelector('.tag-add-btn')
        const addFromInput = () => {
            const value = input.value.trim()
            if (!value) return
            const items = Array.isArray(getDeep(loaded, path)) ? [...getDeep(loaded, path)] : []
            if (items.includes(value)) {
                U.toast('此项已在列表中。', 'info')
                input.value = ''
                return
            }
            items.push(value)
            commitTags(items)
        }
        addBtn?.addEventListener('click', addFromInput)
        input?.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                e.preventDefault()
                addFromInput()
            }
        })
    })

    const goalInput = U.$('#cfgGoalInput', host)
    const goalSave = U.$('#cfgGoalSave', host)
    const goalClear = U.$('#cfgGoalClear', host)
    const runGoal = async goal => {
        ;[goalInput, goalSave, goalClear].forEach(el => el && (el.disabled = true))
        try {
            await commitGoal(goal)
        } catch {
            // save() already explained why
            ;[goalInput, goalSave, goalClear].forEach(el => el && (el.disabled = false))
        }
    }
    const savedGoal = () => findGoal(getDeep(loaded, GOAL_FILTER_PATH)?.regexPatterns)?.goal ?? null
    goalSave?.addEventListener('click', () => {
        const action = goalAction(goalInput.value, savedGoal())
        if (action.type === 'invalid') {
            U.toast('请输入整数积分，例如 6500。', 'error')
            return
        }
        runGoal(action.type === 'clear' ? null : action.goal)
    })
    // Emptying the field with a goal saved turns the button into "清除目标".
    goalInput?.addEventListener('input', () => {
        if (goalSave) goalSave.textContent = goalButtonLabel(goalInput.value, savedGoal())
    })
    goalInput?.addEventListener('keydown', e => {
        if (e.key === 'Enter') goalSave?.click()
    })
    goalClear?.addEventListener('click', () => runGoal(null))

    const tipBtn = U.$('#cfgWebhookFilterTipBtn', host)
    tipBtn?.addEventListener('click', async () => {
        tipBtn.disabled = true
        tipBtn.textContent = '正在应用…'
        try {
            await save(RECOMMENDED_WEBHOOK_FILTER, '推荐 Webhook 过滤规则')
            afterSave(RECOMMENDED_WEBHOOK_FILTER)
        } catch {
            // save() already explained why
        } finally {
            tipBtn.disabled = false
            tipBtn.textContent = '应用推荐过滤规则'
        }
    })
}

function explainConfigError(e) {
    if (e.status === 403) {
        return {
            kind: 'warn',
            message: '控制 API 未开启配置写入。请设置 <code>API_ALLOW_CONFIG_WRITE=true</code> 后重启脚本。'
        }
    }
    if (e.status === 422) {
        const errors = (e.body && e.body.errors) || []
        return {
            kind: 'error',
            message: `<strong>脚本拒绝了此配置</strong><ul>${errors.map(x => `<li>${U.escapeHtml(x)}</li>`).join('')}</ul>`
        }
    }
    return { kind: 'error', message: U.escapeHtml(e.message) }
}

async function save(patch, description) {
    configLoadSequence++
    pendingWrites++
    try {
        const res = await api.patchConfig(patch)
        showNotice('cfgNotice', '')
        U.toast(`已保存（${description}），下次运行生效。`, 'success')
        return res
    } catch (e) {
        const { kind, message } = explainConfigError(e)
        showNotice('cfgNotice', message, kind)
        U.toast(e.message, 'error')
        throw e
    } finally {
        pendingWrites--
    }
}

async function checkDrift() {
    try {
        drift = await api.configDiff()
    } catch {
        drift = null // best-effort; the rest of the page works fine without it
    }
    renderDrift()
}

function renderDrift() {
    const el = U.$('#cfgDrift', rootEl)
    if (!el) return
    if (!drift || drift.upToDate || !drift.addedKeys?.length) {
        el.hidden = true
        el.innerHTML = ''
        return
    }
    const n = drift.addedKeys.length
    el.hidden = false
    el.className = 'notice notice--warn'
    el.innerHTML = `
    <strong>有可同步的配置</strong>  · 脚本新增 ${n} 个字段
    <ul>${drift.addedKeys.map(k => `<li><code>${U.escapeHtml(k)}</code></li>`).join('')}</ul>
    <div class="notice-actions">
      <button type="button" id="cfgSyncBtn" class="btn btn-primary btn-small">立即同步</button>
      <span class="notice-sub">补齐缺失字段并填入默认值，保留现有设置。</span>
    </div>`
    U.$('#cfgSyncBtn', rootEl).addEventListener('click', doSync)
}

async function doSync() {
    const btn = U.$('#cfgSyncBtn', rootEl)
    btn.disabled = true
    btn.textContent = '正在同步…'
    configLoadSequence++
    pendingWrites++
    try {
        const result = await api.syncConfig()
        showNotice('cfgNotice', '')
        U.toast(
            result.patched ? `已同步 ${result.addedKeys.length} 个字段，下次运行生效。` : '配置已是最新。',
            'success'
        )
        await loadConfig(U.$('#cfgReveal', rootEl)?.checked || false) // reload config.json (now includes the synced fields) and re-check drift
    } catch (e) {
        const { kind, message } = explainConfigError(e)
        showNotice('cfgNotice', message, kind)
        btn.disabled = false
        btn.textContent = '立即同步'
    } finally {
        pendingWrites--
    }
}

// Shared by initial load, "从 API 重新加载", the reveal-secrets toggle, and
// post-sync reload - one place that fetches config.json + drift status together.
async function loadConfig(reveal, { preserveEdits = false } = {}) {
    const sequence = ++configLoadSequence
    const res = await api.config(reveal)
    if (sequence !== configLoadSequence || (preserveEdits && (hasRawEdits() || pendingWrites))) return null
    loaded = res.config
    browserChannels = Array.isArray(res.browserChannels) ? res.browserChannels : []
    paint()
    checkDrift() // not awaited - drift banner fills in once it resolves, doesn't block the rest of the page
    return res
}

function paint() {
    editorBaseline = U.$('#cfgEditor', rootEl).value = JSON.stringify(loaded, null, 2)
    U.$('#cfgEditor', rootEl).disabled = false
    U.$('#cfgSave', rootEl).disabled = false
    U.$('#cfgReveal', rootEl).disabled = false
    renderSettings()
    showNotice('cfgNotice', '')
}

export default {
    id: 'config',
    label: '配置',
    interval: 0, // never poll: it would stomp on whatever is in the editor

    mount(root, ctx) {
        rootEl = root
        scriptVersion = ctx?.status?.version || null
        root.innerHTML = `
            <p class="notice notice--warn" id="cfgNotice" hidden></p>
            <div id="cfgDrift" hidden></div>

        <section class="panel toggle-banner" aria-labelledby="cfg-reveal-heading">
          <div class="toggle-banner-copy">
            <h2 class="toggle-banner-title" id="cfg-reveal-heading">显示敏感信息</h2>
                    <p class="toggle-banner-help">查看配置中的令牌等敏感信息需要在控制 API 开启 <code>API_ALLOW_CONFIG_REVEAL=true</code>。</p>
          </div>
          <label class="toggle-banner-toggle" title="从控制 API 读取 Webhook 地址和令牌">
            <input type="checkbox" id="cfgReveal" role="switch" aria-label="显示敏感信息" disabled>
            <span class="toggle-banner-track" aria-hidden="true"></span>
            <span class="visually-hidden">显示敏感信息</span>
          </label>
        </section>

            <section class="panel" aria-labelledby="cfg-settings-heading">
                <div class="panel-head">
                    <h2 id="cfg-settings-heading">设置</h2>
                    <span class="panel-sub">改动会自动保存，并在下次运行时生效。</span>
                </div>
                <div class="cfg-toggle-groups" id="cfgSettings"></div>
            </section>

            <section class="panel" aria-labelledby="cfg-raw-heading">
                <div class="panel-head">
                    <h2 id="cfg-raw-heading">原始配置</h2>
                    <span class="panel-sub">仅提交修改过的字段</span>
                </div>

                <textarea id="cfgEditor" class="editor" spellcheck="false" autocomplete="off" aria-label="config.json" disabled></textarea>

                <div class="form-actions">
                    <button type="button" id="cfgSave" class="btn btn-primary" disabled>保存更改</button>
                    <button type="button" id="cfgReload" class="btn" title="放弃未保存的更改，从脚本重新读取 config.json。">从 API 重新加载</button>
                </div>
            </section>`

        U.$('#cfgReload', root).addEventListener('click', () => this.refresh(ctx, { force: true }))

        U.$('#cfgReveal', root).addEventListener('change', async e => {
            try {
                const res = await loadConfig(e.target.checked)
                if (e.target.checked && res?.redacted) {
                    showNotice(
                        'cfgNotice',
                        '控制 API 拒绝显示敏感信息。请设置 <code>API_ALLOW_CONFIG_REVEAL=true</code> 和 <code>API_TOKEN</code> 以启用此功能。'
                    )
                }
            } catch (err) {
                U.toast(err.message, 'error')
            }
        })

        U.$('#cfgSave', root).addEventListener('click', async () => {
            let edited
            try {
                edited = JSON.parse(U.$('#cfgEditor', root).value)
            } catch (err) {
                showNotice('cfgNotice', `JSON 格式无效：${U.escapeHtml(err.message)}`, 'error')
                return
            }

            const patch = deepDiff(loaded, edited)
            if (!Object.keys(patch).length) {
                U.toast('没有需要保存的更改。', 'info')
                return
            }

            if (JSON.stringify(patch).includes(REDACTED)) {
                showNotice(
                    'cfgNotice',
                    '这项更改会将 <code>' +
                        REDACTED +
                        '</code> 写入敏感字段。请先在控制 API 开启 <code>API_ALLOW_CONFIG_REVEAL=true</code>，再勾选「显示敏感信息」。',
                    'error'
                )
                return
            }

            try {
                await save(patch, `${Object.keys(patch).length} 个字段`)
                loaded = edited
                editorBaseline = U.$('#cfgEditor', root).value
                renderSettings()
            } catch {}
        })
    },

    async refresh(ctx, { force = false } = {}) {
        if (!force && (hasRawEdits() || pendingWrites)) return
        scriptVersion = ctx?.status?.version || scriptVersion
        try {
            const reveal = U.$('#cfgReveal', rootEl)?.checked || false
            await loadConfig(reveal, { preserveEdits: !force })
        } catch (e) {
            showNotice('cfgNotice', U.escapeHtml(e.message), 'error')
        }
    },

    canChangeServer() {
        if (pendingWrites) {
            U.toast('请等待配置保存完成。', 'warn')
            return false
        }
        return !hasRawEdits() || window.confirm('放弃未保存的配置更改并切换服务器？')
    },

    onState(status, ctx) {
        if (status?.serverId && status.serverId !== ctx?.status?.serverId) return
        const nextVersion = status?.version || null
        if (nextVersion === scriptVersion) return
        scriptVersion = nextVersion
        if (loaded) renderSettings()
    }
}
