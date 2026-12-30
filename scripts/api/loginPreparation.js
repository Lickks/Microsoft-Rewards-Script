import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { loadAccounts } from './accounts.js'
import { log } from './lib.js'
import { LoginLiveView } from './loginLiveView.js'
import { repairObscuraLoginAnimation, repairObscuraLoginStyles } from './obscuraLoginStyles.js'
import { repairObscuraLoginForms } from './obscuraLoginForms.js'
import { observeObscuraRewardsCallback } from './obscuraRewardsCallback.js'

const require = createRequire(import.meta.url)
const LOGIN_URL = 'https://rewards.bing.com/auth/login'
const CHALLENGE_TIMEOUT_MS = 10 * 60 * 1000
const LOGIN_HOSTS = new Set([
    'login.live.com',
    'account.live.com',
    'account.microsoft.com',
    'login.microsoftonline.com',
    'rewards.bing.com',
    'www.bing.com',
    'cn.bing.com',
    'bing.com'
])

function failure(code, message) {
    return Object.assign(new Error(message), { code })
}

function storedPlatforms(sessions) {
    const stored = new Map()
    for (const session of sessions) {
        if (!session.hasStorageState) continue
        const email = session.email.toLowerCase()
        if (!stored.has(email)) stored.set(email, new Set())
        if (session.hasActiveCookies ?? session.cookieCount) stored.get(email).add(session.platform)
    }
    return stored
}

export async function openRewardsVerificationPage(page) {
    const hostLabel = () => {
        const url = URL.parse(page.url())
        return url?.protocol === 'https:' && LOGIN_HOSTS.has(url.hostname) ? url.hostname : '未到达微软站点'
    }
    let response
    try {
        response = await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 20000 })
    } catch (error) {
        const stage = hostLabel()
        const networkError = error?.message?.match(/\bnet::ERR_[A-Z0-9_]+\b/)?.[0]
        const reason = error?.name === 'TimeoutError' ? '页面加载超时' : networkError || '页面加载失败'
        throw failure('LOGIN_CONFLICT', `Rewards 核验${reason}（${stage}）。请稍后再点「验证登录」。`)
    }
    const host = hostLabel()
    if (!response) {
        throw failure('LOGIN_CONFLICT', `Rewards 核验没有收到页面响应（${host}）。请稍后再点「验证登录」。`)
    }
    if (!response.ok()) {
        throw failure(
            'LOGIN_CONFLICT',
            `Rewards 核验页面返回 HTTP ${response.status()}（${host}）。请稍后再点「验证登录」。`
        )
    }
    if (host === '未到达微软站点') {
        throw failure('LOGIN_CONFLICT', 'Rewards 核验未到达微软站点。请稍后再点「验证登录」。')
    }
    if (host !== 'bing.com' && !host.endsWith('.bing.com')) {
        throw failure('LOGIN_CONFLICT', `Rewards 核验被转到微软登录页（${host}）。请等原窗口完成登录后再验证。`)
    }
}

function currentPage(context) {
    const page = context.pages().at(-1)
    if (!page) throw failure('LOGIN_CONFLICT', '登录页面已关闭，请重新准备该账号。')
    const url = new URL(page.url())
    if (url.protocol !== 'https:' || !LOGIN_HOSTS.has(url.hostname)) {
        throw failure('LOGIN_CONFLICT', '登录页面已离开受支持的微软站点。')
    }
    return { page, host: url.hostname }
}

export class LoginPreparation {
    constructor(configRevision, readStoredSessions = () => [], onIdle = () => {}) {
        this.configRevision = configRevision
        this.readStoredSessions = readStoredSessions
        this.onIdle = onIdle
        this.accounts = new Map()
        this.challenge = null
        this.checking = false
        this.signingIn = false
        this.loginQueue = []
        this.revision = null
    }

    get running() {
        return this.checking || this.signingIn
    }

    status(index, revision = this.configRevision()) {
        if (!revision || this.revision !== revision) return { state: 'pending' }
        return this.accounts.get(index) ?? { state: 'pending' }
    }

    describeAccounts(accounts, sessionPath) {
        const revision = this.configRevision()
        let stored
        try {
            if (revision) stored = storedPlatforms(this.readStoredSessions(sessionPath))
        } catch {
            // Account controls still work when the session metadata is temporarily unavailable.
        }
        for (const account of accounts) {
            const login = this.status(account.index, revision)
            const platforms = stored?.get(account.email.toLowerCase())
            let sessionState = 'unknown'
            if (stored) {
                if (!platforms) sessionState = 'first'
                else if (!platforms.size) sessionState = 'expired'
                else sessionState = 'stored'
            }
            account.login = { ...login, sessionState, unified: true, automatic: true }
        }
    }

    invalidate(email) {
        for (const account of loadAccounts()) {
            if (account.email.toLowerCase() === email.toLowerCase()) {
                this.accounts.set(account.index, {
                    state: 'pending',
                    reason: '请复核会话是否仍然有效。'
                })
            }
        }
    }

    recordAppLogin(email, authorized) {
        const account = loadAccounts().find(item => item.email.toLowerCase() === email.toLowerCase())
        if (!account) return
        const revision = this.configRevision()
        if (!revision) return
        if (this.revision !== revision) {
            this.accounts.clear()
            this.revision = revision
        }
        // The worker attempts App authorization only after the mobile web login.
        this.accounts.set(account.index, { state: 'ready', appAuthorized: authorized })
    }

    start(accounts, platform) {
        if (platform && this.running) throw failure('LOGIN_CONFLICT', '请先完成当前登录。')
        if (this.checking) throw failure('LOGIN_CONFLICT', '正在核验账号，请等待本轮核验结束。')
        const revision = this.configRevision()
        if (!revision) throw failure('LOGIN_CONFLICT', '无法读取运行配置，请检查后重试。')
        if (this.signingIn && this.revision !== revision) {
            throw failure('LOGIN_CONFLICT', '配置已变化，请等待正在进行的登录结束。')
        }
        const { MicrosoftRewardsBot } = require('../../dist/index.js')
        const { loadAccounts: loadRuntimeAccounts, loadConfig } = require('../../dist/util/Load.js')
        const runtimeAccounts = loadRuntimeAccounts()
        const emails = runtimeAccounts.map(account => account.email.toLowerCase())
        if (new Set(emails).size !== emails.length) {
            throw failure('BAD_REQUEST', '存在重复的微软账号邮箱，请修正账号配置后重试。')
        }
        const config = loadConfig(true)
        const stored = storedPlatforms(this.readStoredSessions(config.sessionPath))
        if (this.revision !== revision) this.accounts.clear()
        this.revision = revision
        if (platform === 'app' && this.status(accounts[0].index, revision).state !== 'ready') {
            throw failure('LOGIN_CONFLICT', '请先完成网页登录核验，再进行 App 授权。')
        }
        const pending = []
        for (const account of accounts) {
            if (['needsLogin', 'waiting'].includes(this.status(account.index, revision).state)) continue
            const savedPlatforms = stored.get(account.email.toLowerCase()) ?? new Set()
            const previous = this.status(account.index, revision)
            this.accounts.set(account.index, { state: 'queued', hasStoredSession: savedPlatforms.size > 0 })
            pending.push({
                ...account,
                runtime: runtimeAccounts.find(candidate => candidate.email === account.email),
                savedPlatforms,
                platform,
                wasReady: previous.state === 'ready',
                appAuthorized: previous.appAuthorized
            })
        }
        if (pending.length) void this.prepare(() => new MicrosoftRewardsBot(config), pending)
    }

    async prepare(createBot, accounts) {
        this.checking = true
        try {
            const remaining = accounts.values()
            await Promise.all(
                Array.from({ length: Math.min(3, accounts.length) }, async () => {
                    for (const account of remaining) await this.checkAccount(createBot, account)
                })
            )
        } finally {
            this.checking = false
            if (!this.running) this.onIdle()
        }
    }

    async checkAccount(createBot, account) {
        const { index, savedPlatforms, platform: requestedPlatform } = account
        const hasStoredSession = savedPlatforms.size > 0
        this.accounts.set(index, { state: 'checking', hasStoredSession, network: { http: 'checking' } })
        try {
            if (!account.runtime) throw new Error('账号配置已变化，请重新核验。')
            const bot = createBot()
            try {
                await bot.verifyLoginHttp(account.runtime)
            } catch {
                if (['app', 'unified'].includes(requestedPlatform) && account.wasReady) {
                    this.accounts.set(index, {
                        state: 'ready',
                        appAuthorized: account.appAuthorized,
                        reason: '暂时无法连接微软，请稍后重试。'
                    })
                    return
                }
                this.accounts.set(index, {
                    state: 'blocked',
                    hasStoredSession,
                    reason: '独立 HTTP 连接微软失败。',
                    network: { http: 'failed' }
                })
                return
            }
            const unified = requestedPlatform === 'unified'
            const explicit = requestedPlatform && !unified
            const platforms = bot.needsDesktopLogin() ? ['mobile', 'desktop'] : ['mobile']
            const missing = explicit ? [requestedPlatform] : []
            for (const platform of explicit ? [] : platforms) {
                if ((unified && platform === 'mobile') || !savedPlatforms.has(platform)) {
                    missing.push(platform)
                    continue
                }
                this.accounts.set(index, {
                    state: 'checking',
                    platform,
                    hasStoredSession,
                    network: { http: 'ok', browser: 'checking' }
                })
                if (!(await this.checkStoredSession(bot, account, platform))) missing.push(platform)
            }
            if (!missing.length) {
                this.accounts.set(index, {
                    state: 'ready',
                    network: { http: 'ok', browser: 'ok' },
                    appAuthorized: account.appAuthorized
                })
                return
            }
            this.accounts.set(index, {
                state: 'needsLogin',
                platform: missing[0],
                hasStoredSession,
                network: { http: 'ok' }
            })
            this.loginQueue.push({ createBot, account, platforms: missing })
            void this.processLoginQueue()
        } catch (error) {
            this.block(index, error)
        }
    }

    block(index, error) {
        this.accounts.set(index, {
            ...this.accounts.get(index),
            state: 'blocked',
            reason: error instanceof Error ? error.message : '准备登录失败，请重试。'
        })
    }

    async checkStoredSession(bot, account, platform) {
        const {
            hasRewardsSession,
            verifyRewardsDashboardIdentity
        } = require('../../dist/browser/auth/PreparedSession.js')
        const mobile = platform === 'mobile'
        const page = await this.openBrowser(bot, account, mobile)
        const context = page.context()
        try {
            const identity = await verifyRewardsDashboardIdentity(page, bot.browser.react, account.email)
            if (identity === 'mismatch') return false
            if (identity === 'unavailable') {
                const response = await this.navigateLogin(page, account.index)
                if (response.host === 'login.live.com' || response.host === 'login.microsoftonline.com') return false
                if (!(await hasRewardsSession(page, bot.config.browserChannel))) {
                    const signInLink = page.locator('a[href*="/auth/login"]').first()
                    if (await signInLink.isVisible().catch(() => false)) return false
                    throw new Error('微软已响应，暂时无法确认会话。请稍后重新核验。')
                }
            }
            // Keep the approved mobile session intact during background readiness checks.
            return true
        } finally {
            await bot.browser.func.closeBrowser(context, account.email, false)
        }
    }

    async processLoginQueue() {
        if (this.signingIn) return
        this.signingIn = true
        try {
            while (this.loginQueue.length) {
                const { createBot, account, platforms } = this.loginQueue.shift()
                try {
                    const bot = createBot()
                    let appAuthorized = account.appAuthorized
                    for (const platform of platforms) {
                        const result = await this.signIn(bot, account, platform)
                        if (result !== undefined) appAuthorized = result
                    }
                    const otherPlatformsReady =
                        !account.platform ||
                        account.platform === 'unified' ||
                        account.wasReady ||
                        (account.platform === 'mobile' && !bot.needsDesktopLogin())
                    this.accounts.set(account.index, {
                        state: otherPlatformsReady ? 'ready' : 'pending',
                        network: { http: 'ok', browser: 'ok' },
                        ...(appAuthorized !== undefined && { appAuthorized })
                    })
                } catch (error) {
                    if (account.platform && account.wasReady) {
                        this.accounts.set(account.index, {
                            state: 'ready',
                            appAuthorized: account.appAuthorized,
                            reason: error instanceof Error ? error.message : String(error)
                        })
                    } else {
                        this.block(account.index, error)
                    }
                }
            }
        } finally {
            this.signingIn = false
            if (!this.running) this.onIdle()
        }
    }

    async openBrowser(bot, account, mobile, fresh = false) {
        try {
            return await bot.openLoginPage(account.runtime, mobile, fresh)
        } catch {
            throw new Error('无法启动用于核验的浏览器。')
        }
    }

    async navigateLogin(page, index) {
        try {
            const response = await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 25000 })
            if (!response?.ok()) throw new Error('登录页面请求失败')
            const current = currentPage(page.context())
            this.accounts.get(index).network.browser = 'ok'
            return current
        } catch {
            this.accounts.get(index).network.browser = 'failed'
            throw new Error('浏览器连接微软登录页面失败。')
        }
    }

    async signIn(bot, account, platform) {
        const { URLs } = require('../../dist/constants/urls.js')
        const {
            hasBingRewardsData,
            hasRewardsSession,
            verifyAccountProfile,
            verifyRewardsDashboardIdentity
        } = require('../../dist/browser/auth/PreparedSession.js')
        const { saveStorageState } = require('../../dist/util/SessionStore.js')
        const mobile = platform !== 'desktop'
        const includeApp = platform === 'app' || account.platform === 'unified'
        const unified = includeApp || !account.platform
        const status = this.accounts.get(account.index)
        this.accounts.set(account.index, {
            state: 'needsLogin',
            platform,
            hasStoredSession: status.hasStoredSession,
            network: { http: 'ok' }
        })
        const needsApp =
            platform === 'app' || (mobile && (bot.needsAppActivities() || bot.config.experimental.edgeBrowsing))
        const hasSession = account.savedPlatforms.has(mobile ? 'mobile' : 'desktop')
        let page = await this.openBrowser(bot, account, mobile, Boolean(account.platform && !hasSession))
        let context = page.context()
        let bingStarted = false
        let webReady = false
        let appAuthorized
        try {
            if (account.platform && hasSession) {
                const identity = await verifyRewardsDashboardIdentity(page, bot.browser.react, account.email)
                if (identity === 'match') {
                    webReady = await hasBingRewardsData(page)
                    bingStarted = !webReady
                }
                if (!bingStarted && (!unified || identity === 'mismatch')) {
                    await bot.browser.func.closeBrowser(context, account.email, false)
                    page = await this.openBrowser(bot, account, mobile, true)
                    context = page.context()
                    webReady = false
                }
            }
            const viewport = page.viewportSize()
            if (mobile && viewport && (viewport.width >= viewport.height || viewport.width > 600)) {
                await page.setViewportSize({ width: 390, height: 844 })
            }
            if (bot.config.browserChannel === 'obscura') {
                await context.addInitScript(repairObscuraLoginForms)
                observeObscuraRewardsCallback(context, `ACCOUNT_${account.index} ${platform}`)
                await context.addInitScript(repairObscuraLoginAnimation)
                if (account.platform) await context.addInitScript(repairObscuraLoginStyles)
            }
            if (webReady) {
                if (needsApp) return await this.authorizeApp(bot, account, page)
                return
            }
            const openBing = async () => {
                await page.goto(URLs.auth.bingSignIn, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {})
            }
            if (bingStarted) await openBing()
            else await this.navigateLogin(page, account.index)
            const verify = async isActive => {
                const probe = await context.newPage().catch(() => {
                    throw failure('LOGIN_CONFLICT', '无法打开用于核验的任务浏览器，请重试。')
                })
                try {
                    const dashboardIdentity = await verifyRewardsDashboardIdentity(
                        probe,
                        bot.browser.react,
                        account.email
                    )
                    if (dashboardIdentity === 'mismatch') {
                        throw failure('LOGIN_CONFLICT', 'Rewards 当前登录的邮箱与配置账号不一致，请切换账号后重试。')
                    }
                    if (dashboardIdentity !== 'match') {
                        await openRewardsVerificationPage(probe).catch(error => {
                            log('WARN', '[LOGIN-VERIFY]', `ACCOUNT_${account.index} ${platform}`, error.message)
                            throw error
                        })
                        if (
                            !(await hasRewardsSession(
                                probe,
                                bot.config.browserChannel,
                                account.platform ? true : undefined
                            ).catch(() => false))
                        ) {
                            throw failure('LOGIN_CONFLICT', '任务浏览器未能确认 Rewards 会员会话，请重试。')
                        }
                        if (!(await verifyAccountProfile(probe, account.email).catch(() => false))) {
                            throw failure('LOGIN_CONFLICT', '微软账号资料页未能确认配置的邮箱，请检查资料页后重试。')
                        }
                    }
                    if (!(await hasBingRewardsData(probe))) {
                        if (!bingStarted) {
                            bingStarted = true
                            await openBing()
                            if (!(await hasBingRewardsData(probe))) {
                                throw failure(
                                    'LOGIN_CONFLICT',
                                    '已在当前窗口打开 Bing 登录，请完成微软确认后再点「验证登录」。'
                                )
                            }
                        } else {
                            throw failure('LOGIN_CONFLICT', 'Bing 还没有返回会员数据，请在当前窗口完成登录后再验证。')
                        }
                        const identity = await verifyRewardsDashboardIdentity(probe, bot.browser.react, account.email)
                        if (identity !== 'match') {
                            throw failure('LOGIN_CONFLICT', 'Bing 登录后未能确认 Rewards 邮箱，请用配置中的账号登录。')
                        }
                    }
                    // Keep an existing login until its replacement passes the App check.
                    // For first login, save verified web access before opening App consent.
                    if (includeApp && needsApp && hasSession) return true
                    if (needsApp && account.platform === 'mobile') {
                        appAuthorized = await bot.verifyMobileAppLogin(probe, account.runtime).catch(() => false)
                    }
                    const storage = await context.storageState().catch(() => {
                        throw failure('LOGIN_CONFLICT', '无法读取已核验的登录会话，请重试。')
                    })
                    if (!isActive() || this.revision !== this.configRevision()) return false
                    try {
                        saveStorageState(bot.config.sessionPath, account.email, mobile, storage)
                    } catch {
                        throw failure('LOGIN_CONFLICT', '无法保存已核验的登录会话，请重试。')
                    }
                    return true
                } finally {
                    await probe.close().catch(() => {})
                }
            }
            const webPlatform = mobile ? 'mobile' : 'desktop'
            this.accounts.set(account.index, {
                ...this.accounts.get(account.index),
                platform: webPlatform,
                state: 'waiting'
            })
            const reachedBing = () => {
                const url = URL.parse(page.url())
                return url?.protocol === 'https:' && LOGIN_HOSTS.has(url.hostname) && url.hostname.endsWith('bing.com')
            }
            const continueToApp = await this.waitForAI(
                context,
                account,
                webPlatform,
                verify,
                true,
                unified ? reachedBing : null
            )
            if (needsApp && (includeApp || continueToApp)) {
                return await this.authorizeApp(bot, account, page)
            }
            return appAuthorized
        } finally {
            await bot.browser.func.closeBrowser(context, account.email, false)
        }
    }

    async authorizeApp(bot, account, page) {
        const { MobileAccessLogin } = require('../../dist/browser/auth/methods/MobileAccessLogin.js')
        const { AppSessionError } = require('../../dist/index.js')
        const { saveStorageState } = require('../../dist/util/SessionStore.js')
        const context = page.context()
        const verifySession = async isActive => {
            try {
                const candidate = await context.storageState()
                const verified = await bot.verifyAppSession(account.runtime, candidate)
                if (!isActive() || this.revision !== this.configRevision()) {
                    throw failure('LOGIN_CONFLICT', '授权已过期或配置已变化，请重新授权。')
                }
                saveStorageState(bot.config.sessionPath, account.email, true, verified)
                return true
            } catch (error) {
                if (error instanceof AppSessionError) throw failure('LOGIN_CONFLICT', error.message)
                if (error?.code === 'LOGIN_CONFLICT') throw error
                throw failure('LOGIN_CONFLICT', 'App 会话核验或保存失败，请重试。')
            }
        }
        this.accounts.set(account.index, { ...this.accounts.get(account.index), state: 'checking', platform: 'app' })
        if (await bot.verifyMobileAppLogin(page, account.runtime)) return verifySession(() => true)

        const hasCallback = await new MobileAccessLogin(bot, page).openInteractive(account.email).catch(() => {
            throw failure('LOGIN_CONFLICT', '微软 App 授权页打开失败，请重试。')
        })
        const verify = async isActive => {
            if (!hasCallback()) {
                throw failure('LOGIN_CONFLICT', '尚未收到本次授权回调，请在微软页面完成登录确认。')
            }
            return verifySession(isActive)
        }
        if (hasCallback()) return verify(() => true)
        this.accounts.set(account.index, { ...this.accounts.get(account.index), state: 'waiting', platform: 'app' })
        await this.waitForAI(context, account, 'app', verify, true, hasCallback)
        return true
    }

    waitForAI(context, account, platform, verify, live = false, ready = null) {
        return new Promise((resolve, reject) => {
            const expiresAt = Date.now() + CHALLENGE_TIMEOUT_MS
            const liveView = live
                ? new LoginLiveView(
                      context,
                      () => {
                          try {
                              return currentPage(context)
                          } catch {
                              return null
                          }
                      },
                      `ACCOUNT_${account.index} ${platform}`
                  )
                : null
            const finish = (error, continueToApp = false) => {
                clearTimeout(timer)
                liveView?.close()
                this.challenge = null
                if (error) reject(error)
                else resolve(continueToApp)
            }
            const timer = setTimeout(() => finish(new Error('登录等待超时，请重新打开。')), CHALLENGE_TIMEOUT_MS)
            this.challenge = {
                id: randomUUID(),
                accountIndex: account.index,
                email: account.email,
                platform,
                expiresAt,
                context,
                verify,
                ready,
                finish,
                busy: false,
                liveView
            }
        })
    }

    describe(challenge = this.challenge) {
        if (!challenge) return null
        const { id, accountIndex, email, platform, expiresAt } = challenge
        return {
            id,
            accountIndex,
            email,
            platform,
            expiresAt,
            ...(challenge.ready && { canVerify: challenge.ready() })
        }
    }

    getChallenge(id) {
        const challenge = this.challenge
        if (!challenge || challenge.id !== id || challenge.expiresAt <= Date.now()) {
            throw failure('LOGIN_CONFLICT', '这次登录已结束或已过期。')
        }
        return challenge
    }

    async openLiveView(challenge) {
        const { liveView, context } = challenge
        if (!liveView) throw failure('LOGIN_CONFLICT', '此登录任务没有面板直播画面。')
        const { page, host } = currentPage(context)
        try {
            await liveView.open(page)
        } catch {
            throw failure('LOGIN_CONFLICT', '无法开启登录画面，请重新打开登录。')
        }
        this.getChallenge(challenge.id)
        return { liveView, page, host }
    }

    async interact(id, command) {
        const challenge = this.getChallenge(id)
        if (challenge.busy) throw failure('LOGIN_CONFLICT', '上一个登录操作正在执行。')
        challenge.busy = true
        try {
            if (command.action === 'cancel') {
                challenge.finish(new Error('已取消本次登录。'))
                return { cancelled: true }
            }
            if (command.action === 'verify') {
                if (challenge.liveView) {
                    challenge.liveView.verifying = true
                    void challenge.liveView.logVerificationPage().catch(() => {})
                }
                const isActive = () => this.challenge === challenge && challenge.expiresAt > Date.now()
                const verified = await challenge.verify(isActive).catch(error => {
                    if (error?.code === 'LOGIN_CONFLICT') throw error
                    return false
                })
                if (!verified) {
                    throw failure('LOGIN_CONFLICT', '尚未确认 Rewards 会话和账号身份，请检查登录页面。')
                }
                if (this.challenge !== challenge) throw failure('LOGIN_CONFLICT', '这次登录已过期。')
                challenge.finish(null, command.unified === true && challenge.platform === 'mobile')
                return { verified: true }
            }
            const { page, host } = currentPage(challenge.context)
            switch (command.action) {
                case 'frame': {
                    const { liveView } = await this.openLiveView(challenge)
                    const frame = liveView.frame?.frame
                    return {
                        host,
                        viewport: page.viewportSize(),
                        ...(frame && frame.id !== command.previousFrame && { frame })
                    }
                }
                case 'wheel':
                    if (!challenge.liveView || !Number.isInteger(command.deltaY) || Math.abs(command.deltaY) > 1500)
                        break
                    await page.mouse.wheel(0, command.deltaY)
                    return { ok: true }
                case 'view': {
                    const png = await page.screenshot({ timeout: 5000, scale: 'css' })
                    return {
                        ...this.describe(challenge),
                        host,
                        path: new URL(page.url()).pathname,
                        image: png.toString('base64'),
                        viewport: page.viewportSize()
                    }
                }
                case 'click': {
                    const { x, y } = command
                    const viewport = page.viewportSize()
                    if (
                        !viewport ||
                        !Number.isInteger(x) ||
                        !Number.isInteger(y) ||
                        x < 0 ||
                        y < 0 ||
                        x >= viewport.width ||
                        y >= viewport.height
                    )
                        break
                    if (challenge.liveView) await challenge.liveView.click(page, x, y)
                    else await page.mouse.click(x, y)
                    return { ok: true }
                }
                case 'text':
                    if (typeof command.text !== 'string' || !command.text || command.text.length > 1024) break
                    await page.keyboard.insertText(command.text)
                    return { ok: true }
                case 'key':
                    if (
                        ![
                            'Enter',
                            'Tab',
                            'Shift+Tab',
                            'Backspace',
                            'Delete',
                            'Escape',
                            'Control+a',
                            'ArrowLeft',
                            'ArrowRight',
                            'ArrowUp',
                            'ArrowDown',
                            'Home',
                            'End'
                        ].includes(command.key)
                    )
                        break
                    await page.keyboard.press(command.key)
                    return { ok: true }
            }
            throw failure('BAD_REQUEST', '登录操作或参数无效。')
        } catch (error) {
            if (error?.code === 'LOGIN_CONFLICT' || error?.code === 'BAD_REQUEST') throw error
            throw failure('LOGIN_CONFLICT', '无法操作当前登录页面，请刷新登录画面后重试。')
        } finally {
            challenge.busy = false
            if (challenge.liveView) challenge.liveView.verifying = false
        }
    }
}
