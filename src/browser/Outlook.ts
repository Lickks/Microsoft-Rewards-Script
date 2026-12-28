import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserContext, Frame, Page } from 'patchright'
import { configureMediaBlocking, suspendMediaBlocking } from './MediaBlocker'
import type { BrowserSession, MicrosoftRewardsBot } from '../index'
import type { Account } from '../interface/Account'
import { isMailbox, mailboxState, navigateOutlook } from '../util/OutlookState'
import { saveDesktopOutlook, type StorageState } from '../util/SessionStore'

const signInHosts = new Set([
    'login.live.com',
    'login.microsoftonline.com',
    'account.live.com',
    'account.microsoft.com'
])

// Restrict identity checks to the active profile. A message or another account in the switcher can contain the same address.
const currentFields = [
    '#mectrl_currentAccount_secondary',
    '#mectrl_currentAccount_email',
    '#mectrl_currentAccount [data-testid="email"]',
    '#mectrl_currentAccount [data-testid="account-email"]',
    '[data-testid="current-account-email"]'
].join(', ')
const profileButtons = [
    '#O365_MeFlexPane_ButtonID',
    '#mectrl_main_trigger',
    '#O365_MainLink_Me',
    '#O365_HeaderRightRegion [data-testid="account-manager-button"]',
    '[role="banner"] button[aria-label*="account manager" i]',
    '[role="banner"] button[aria-label*="帐户管理器"]',
    '[role="banner"] button[aria-label*="账户管理器"]'
].join(', ')

const header = 'body > header, [role="banner"], #O365_HeaderRightRegion, #O365_NavHeader'
const accountName = /account manager|manage your account|[账帐]户管理|帳戶管理|管理你的[账帐]户|我的[账帐]户/i

async function inspectProfile(frame: Frame) {
    // Locators also traverse open shadow roots. Never collect the contents of the entire menu.
    const fields = await frame
        .locator(currentFields)
        .evaluateAll(nodes =>
            nodes
                .filter(node => !node.closest('[hidden], [aria-hidden="true"]') && node.getClientRects().length)
                .map(node => node.textContent ?? '')
        )
    const scope = frame.parentFrame() ? frame.locator('body') : frame.locator(header)
    const controls = frame.locator(profileButtons).or(scope.getByRole('button', { name: accountName }))
    const buttons = controls.filter({ visible: true })
    const labels = await buttons.evaluateAll(nodes =>
        nodes.map(node => ({
            aria: node.getAttribute('aria-label') ?? '',
            title: node.getAttribute('title') ?? '',
            expanded: node.getAttribute('aria-expanded') === 'true',
            labelled: (node.getAttribute('aria-labelledby') ?? '')
                .split(/\s+/)
                .map(id => node.ownerDocument.getElementById(id)?.textContent ?? '')
                .join(' ')
        }))
    )
    const addresses = new Map<string, string>()
    const collect = (text: string, source: string) => {
        for (const match of text.matchAll(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/gi)) {
            const address = match[0].toLowerCase()
            if (!addresses.has(address)) addresses.set(address, source)
        }
    }
    for (const field of fields) collect(field, '当前账号区域')
    for (const label of labels) {
        collect(label.aria, '头像 aria-label')
        collect(label.title, '头像 title')
        collect(label.labelled, '头像 aria-labelledby')
    }
    const [address] = addresses.keys()
    return {
        address,
        source: address && addresses.get(address),
        conflict: addresses.size > 1,
        controls,
        buttons,
        count: labels.length,
        expanded: labels.some(label => label.expanded)
    }
}

async function inspectInbox(page: Page) {
    const ready = await page
        .locator(
            '#MailList, #folderPaneDroppableContainer, #ReadingPaneContainerId, [data-app-section="MailList"], [role="tree"]' +
                (/\/inbox(?:\/|$)/i.test(new URL(page.url()).pathname) ? ', [role="main"]' : '')
        )
        .count()
    if (!ready) return null
    const frames = [page.mainFrame()]
    // Only inspect visible Outlook header frames. Never search mail body or third-party frames for identity.
    for (const frame of page.mainFrame().childFrames()) {
        if (new URL(frame.url(), page.url()).origin !== 'https://outlook.live.com') continue
        const element = await frame.frameElement().catch(() => null)
        if (!element) continue
        try {
            if (
                (await element.isVisible()) &&
                (await element.evaluate(
                    (node, selector) => node instanceof Element && Boolean(node.closest(selector)),
                    header
                ))
            )
                frames.push(frame)
        } finally {
            await element.dispose()
        }
    }
    const profiles = await Promise.all(frames.map(inspectProfile))
    const selected = profiles.find(p => p.address) ?? profiles.find(p => p.count) ?? profiles[0]!
    return {
        ...selected,
        count: profiles.reduce((sum, p) => sum + p.count, 0),
        conflict: profiles.some(p => p.conflict || (p.address && p.address !== selected.address)),
        async diagnostic() {
            const matched = await Promise.all(profiles.map(p => p.controls.count()))
            const headerCount = await page.locator(header).count()
            const buttonCount = await page.locator(header).getByRole('button').count()
            return `页头数=${headerCount} | 页头按钮数=${buttonCount} | 子框架数=${page.frames().length - 1} | 已检查页头框架数=${frames.length - 1} | 主页面头像匹配数=${matched[0]} | 框架头像匹配数=${matched.slice(1).reduce((a, b) => a + b, 0)}`
        }
    }
}

// Fluent uses the same Persona markup for message senders. Only trust a card in the selected settings pane.
const accountsTab = 'button[role="tab"][value="accounts-category"]'

async function settingsAddress(page: Page, report: (state: string) => void) {
    const tab = page.locator(accountsTab + '[aria-selected="true"]:visible')
    if ((await tab.count()) !== 1) {
        report('等待帐户选项卡进入选中状态')
        return null
    }
    const panelId = await tab.getAttribute('aria-controls', { timeout: 500 })
    const panel =
        panelId && /^[\w:-]+$/.test(panelId)
            ? page.locator(`[id="${panelId}"]:visible`)
            : tab.locator(
                  'xpath=ancestor::*[@role="dialog" or @aria-modal="true" or self::dialog or @data-app-section="Settings"][1]'
              )
    if ((await panel.count()) !== 1) {
        report('帐户已选中，未定位到唯一的设置面板')
        return null
    }
    const cards = panel.locator('.fui-Persona:visible').filter({
        has: page.locator('.fui-Persona__secondaryText:visible').filter({ hasText: /^\s*Outlook\.com\s*$/i })
    })
    const count = await cards.count()
    if (count > 1) return 'ambiguous'
    if (!count) {
        report('已定位设置面板，等待 Outlook.com 帐户卡片')
        return null
    }
    const names = await cards.locator('.fui-Persona__primaryText:visible').allTextContents()
    const address = names[0]?.trim().toLowerCase()
    if (names.length === 1 && address && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return address
    report('已定位 Outlook.com 帐户卡片，等待唯一的邮箱地址')
    return null
}

async function openAccountSettings(page: Page, report: (state: string) => void) {
    const icon = page
        .locator('button[aria-haspopup="menu"]:visible i.fui-Icon-font[data-fui-icon]:visible')
        .filter({ hasText: /^\s*\uEC72\s*$/ })
        .filter({
            hasNot: page.locator(
                'xpath=ancestor::*[@data-app-section="MessageList" or @role="toolbar" or @role="listbox"]'
            )
        })
    const settings = page.locator('[role="menuitem"]:visible').filter({
        has: page.locator('.fui-MenuItem__content').filter({ hasText: /^\s*(设置|設定|Settings)\s*$/i })
    })
    const tab = page.locator(accountsTab + ':visible')
    let step = '打开菜单'
    try {
        if (!(await tab.count())) {
            if (!(await settings.count())) {
                const count = await icon.count()
                if (!count) return null
                if (count > 1) return '菜单图标不唯一，跳过点击'
                report('检测到 Outlook 菜单图标，打开菜单')
                const button = icon.locator('xpath=ancestor::*[self::button or @role="button"][1]')
                await ((await button.count()) ? button : icon).click({ timeout: 1500 })
            }
            step = '点击设置菜单项'
            report(step)
            await settings.click({ timeout: 2500 })
        }
        step = '选择帐户选项卡'
        report(step)
        await tab.click({ timeout: 3000 })
        report('等待帐户设置中的 Outlook.com 邮箱地址')
        return 'opened'
    } catch {
        return `${step}失败，未能确认当前账号`
    }
}

async function waitForInbox(
    tabs: Set<Page>,
    email: string,
    report: (state: string) => void
): Promise<StorageState | string> {
    const inboxDeadline = Date.now() + 20_000
    let accountDeadline = 0
    let menuDeadline = 0
    let attempted = false
    let diagnosed = false
    let settingsPage: Page | undefined
    while (tabs.size) {
        const active = [...tabs].filter(tab => !tab.isClosed())
        const mailboxes = active.filter(tab => isMailbox(tab.url()))
        if (mailboxes.length > 1) return '检测到多个收件箱，无法确认当前账号'
        const page = mailboxes[0] ?? active.at(-1)
        if (!page) break
        if (Date.now() >= (accountDeadline || inboxDeadline)) {
            return accountDeadline ? '当前账号地址识别超时' : '收件箱加载超时'
        }
        if (isMailbox(page.url())) {
            const inbox = settingsPage ? null : await inspectInbox(page).catch(() => null)
            if (settingsPage) {
                if (settingsPage !== page) return '邮箱标签页已变化'
            } else if (!inbox) report('等待收件箱页面元素')
            else {
                if (!accountDeadline) {
                    accountDeadline = Date.now() + 15_000
                    report('收件箱已加载')
                }
                if (inbox.conflict) return '当前账号信息冲突，无法确认邮箱'
                if (!inbox.address) {
                    if (!diagnosed && inbox.count === 0 && accountDeadline - Date.now() < 13000) {
                        diagnosed = true
                        report(await inbox.diagnostic().catch(() => '页头诊断期间页面已变化'))
                    }
                    if (inbox.count === 0 || (menuDeadline && Date.now() >= menuDeadline)) {
                        const outcome = await openAccountSettings(page, report)
                        if (outcome === 'opened') {
                            settingsPage = page
                            continue
                        }
                        if (outcome) return outcome
                    }
                    if (inbox.count === 1 && !attempted && !inbox.expanded) {
                        report('检测到账号头像，尝试展开个人资料菜单')
                        const clicked = await inbox.buttons
                            .click({ timeout: 1200 })
                            .then(() => true)
                            .catch(() => false)
                        if (clicked) {
                            attempted = true
                            menuDeadline = Date.now() + 5000
                            report('已点击头像，等待菜单展开')
                        } else report('头像暂不可点击')
                    } else if (inbox.expanded) {
                        report('个人资料菜单已展开，等待当前账号地址')
                    } else if (menuDeadline && Date.now() >= menuDeadline) {
                        return '个人资料菜单展开超时'
                    } else if (!attempted) {
                        report(inbox.count ? '检测到多个头像控件，等待唯一控件' : '未找到账号头像或当前账号地址元素')
                    }
                }
            }
            const address = settingsPage ? await settingsAddress(page, report) : inbox?.address
            if (address === 'ambiguous') return '帐户设置中存在多个 Outlook.com 账号，无法确认当前账号'
            if (address) {
                if (address !== email) return '收件箱账号与配置不一致'
                report(`当前账号与配置一致 | 来源=${settingsPage ? '帐户设置' : inbox?.source}`)
                const state = mailboxState(await page.context().storageState())
                // The tab may redirect while the browser collects storage for all origins.
                if (page.isClosed() || !isMailbox(page.url())) return '邮箱已关闭或已跳转'
                const confirmed = settingsPage
                    ? { address: await settingsAddress(page, report), conflict: false }
                    : await inspectInbox(page)
                if (
                    confirmed?.conflict ||
                    confirmed?.address !== email ||
                    !isMailbox(page.url()) ||
                    [...tabs].filter(tab => !tab.isClosed() && isMailbox(tab.url())).length !== 1
                )
                    return '无法再次确认收件箱账号'
                if (!state.cookies.length) return '未取得可保存的邮箱会话'
                return state
            }
        } else if (signInHosts.has(new URL(page.url()).hostname)) {
            report('等待微软登录跳转')
            // Allow silent SSO redirects, but never submit a password or approve a challenge here.
            const prompt = page.locator(
                'input[type="password"], input[type="email"], input[name="otc"], #tilesHolder, #idDiv_SAOTCAS_Title, #idDiv_SAOTCC_Title'
            )
            if (
                await prompt
                    .first()
                    .isVisible()
                    .catch(() => false)
            )
                return '微软要求重新登录或验证'
        } else report('等待跳转到 Outlook 邮箱地址')
        await delay(300)
    }
    return '邮箱标签页已关闭'
}

export function beginOutlookVisit(context: BrowserContext, timeout = 60_000) {
    // Track only this visit's tabs. A Microsoft redirect can open the inbox in a popup.
    const tabs = new Set<Page>()
    let finished = false
    const track = (page: Page) => {
        if (finished) {
            void page.close().catch(() => {})
            return
        }
        tabs.add(page)
        page.on('popup', track)
    }
    // Navigation may finish before Rewards login. Defer all database writes until both accounts are verified.
    const navigation = context
        .newPage()
        .then(async page => {
            track(page)
            if (finished) return false
            await navigateOutlook(page, Math.min(timeout, 60_000))
            return true
        })
        .catch(() => false)
    return {
        tabs,
        navigation,
        async close() {
            finished = true
            await Promise.allSettled([...tabs].map(page => page.close()))
            tabs.clear()
        }
    }
}

export async function refreshOutlook(
    bot: MicrosoftRewardsBot,
    session: BrowserSession,
    account: Account,
    timeout = 95_000
): Promise<void> {
    const hint = 'npm.cmd run outlook -- ' + (account.slot ?? '<邮箱地址>') + ' --fresh'
    const warn = (message: string) =>
        bot.logger.warn(false, 'OUTLOOK', message + '，保留原邮箱记录并继续 Rewards。如需补登请运行 ' + hint)
    let stage = '打开邮箱'
    let timer: NodeJS.Timeout | undefined
    const report = (state: string) => {
        if (stage === state) return
        stage = state
        bot.logger.debug(false, 'OUTLOOK', state)
    }
    suspendMediaBlocking(bot, session.context)
    const visitState = session.outlookVisit ?? beginOutlookVisit(session.context, timeout)
    try {
        bot.logger.info(
            false,
            'OUTLOOK',
            session.outlookVisit ? '检查并行打开的 Outlook 标签页' : '正在同一桌面窗口打开 Outlook'
        )
        const visit = async () => {
            if (!(await visitState.navigation)) return '打开邮箱失败'
            return waitForInbox(visitState.tabs, account.email.toLowerCase(), report)
        }
        // Only the winning result may write to SQLite, even if a late navigation completes after the timeout.
        const result = await Promise.race([
            visit(),
            new Promise<string>(resolve => {
                timer = setTimeout(() => resolve(`等待邮箱超时，未能确认收件箱和账号 | 阶段=${stage}`), timeout)
            })
        ])
        if (typeof result === 'string') return warn(result)
        stage = '写入 outlook.db'
        bot.logger.debug(
            false,
            'OUTLOOK',
            `收件箱账号验证通过，准备写入 outlook.db | Cookie数=${result.cookies.length}`
        )
        const saved = saveDesktopOutlook(
            bot.config.sessionPath,
            account.email,
            result,
            account.saveFingerprint.desktop ? session.fingerprint : undefined
        )
        const before = typeof saved.previousAt === 'number' ? new Date(saved.previousAt).toLocaleString('zh-CN') : '无'
        bot.logger.info(
            false,
            'OUTLOOK',
            `桌面端 Outlook 会话已更新并回读验证 | Cookie数=${saved.previousCount ?? '未知'} → ${saved.count} | 更新时间=${before} → ${new Date(saved.updatedAt).toLocaleString('zh-CN')}`
        )
    } catch {
        warn(`${stage}失败`)
    } finally {
        clearTimeout(timer)
        await visitState.close()
        delete session.outlookVisit
        await configureMediaBlocking(bot, session.context)
    }
}
