import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { loadAccounts } from './accounts.js'

const require = createRequire(import.meta.url)
const LOGIN_URL = 'https://rewards.bing.com/auth/login'
const CHALLENGE_TIMEOUT_MS = 10 * 60 * 1000
const LOGIN_HOSTS = new Set([
    'login.live.com',
    'account.live.com',
    'account.microsoft.com',
    'login.microsoftonline.com',
    'rewards.bing.com',
    'www.bing.com'
])

function failure(code, message) {
    return Object.assign(new Error(message), { code })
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
    constructor(configRevision) {
        this.configRevision = configRevision
        this.accounts = new Map()
        this.challenge = null
        this.running = false
        this.revision = null
    }

    status(index, revision = this.configRevision()) {
        if (!revision || this.revision !== revision) return { state: 'pending' }
        return this.accounts.get(index) ?? { state: 'pending' }
    }

    assertReady(accounts) {
        if (this.running) throw failure('LOGIN_NOT_READY', '正在准备登录，请等待本批账号就绪。')
        const revision = this.configRevision()
        const pending = accounts.filter(account => this.status(account.index, revision).state !== 'ready')
        if (pending.length) {
            throw failure('LOGIN_NOT_READY', `${pending.length} 个账号尚未就绪。请先在账号页登录本批。`)
        }
    }

    invalidate(email) {
        for (const account of loadAccounts()) {
            if (account.email.toLowerCase() === email.toLowerCase()) {
                this.accounts.set(account.index, { state: 'blocked', reason: '会话失效，请重新准备登录。' })
            }
        }
    }

    start(accounts) {
        if (this.running) throw failure('LOGIN_CONFLICT', '已有一批账号正在准备登录。')
        const revision = this.configRevision()
        if (!revision) throw failure('LOGIN_CONFLICT', '无法读取运行配置，请检查后重试。')
        const { MicrosoftRewardsBot } = require('../../dist/index.js')
        const { loadAccounts: loadRuntimeAccounts, loadConfig } = require('../../dist/util/Load.js')
        const runtimeAccounts = loadRuntimeAccounts()
        const emails = runtimeAccounts.map(account => account.email.toLowerCase())
        if (new Set(emails).size !== emails.length) {
            throw failure('BAD_REQUEST', '存在重复的微软账号邮箱，请修正账号配置后重试。')
        }
        const bot = new MicrosoftRewardsBot(loadConfig(true))
        if (this.revision !== revision) this.accounts.clear()
        this.revision = revision
        this.running = true
        const pending = accounts.map(account => {
            const runtime = runtimeAccounts.find(candidate => candidate.email === account.email)
            this.accounts.set(account.index, { state: 'queued' })
            return { ...account, runtime }
        })
        void this.prepare(bot, pending)
    }

    async prepare(bot, accounts) {
        try {
            for (const account of accounts) {
                try {
                    if (!account.runtime) throw new Error('账号配置已变化，请重新准备登录。')
                    this.accounts.set(account.index, { state: 'checking', network: { http: 'checking' } })
                    try {
                        await bot.verifyLoginHttp(account.runtime)
                    } catch {
                        this.accounts.set(account.index, {
                            state: 'blocked',
                            reason: '独立 HTTP 连接微软失败。',
                            network: { http: 'failed' }
                        })
                        continue
                    }
                    const platforms = bot.needsDesktopLogin() ? ['mobile', 'desktop'] : ['mobile']
                    for (const platform of platforms) {
                        await this.preparePlatform(bot, account, platform)
                    }
                    this.accounts.set(account.index, { state: 'ready', network: { http: 'ok', browser: 'ok' } })
                } catch (error) {
                    this.accounts.set(account.index, {
                        ...this.accounts.get(account.index),
                        state: 'blocked',
                        reason: error instanceof Error ? error.message : '准备登录失败，请重试。'
                    })
                }
            }
        } finally {
            this.running = false
        }
    }

    async preparePlatform(bot, account, platform) {
        const { hasRewardsSession, verifyAccountProfile } = require('../../dist/browser/auth/PreparedSession.js')
        const { saveStorageState } = require('../../dist/util/SessionStore.js')
        const mobile = platform === 'mobile'
        this.accounts.set(account.index, { state: 'checking', platform, network: { http: 'ok', browser: 'checking' } })
        let context
        try {
            let page
            try {
                page = await bot.openLoginPage(account.runtime, mobile)
                context = page.context()
                const response = await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 25000 })
                if (!response?.ok()) throw new Error('登录页面请求失败')
                currentPage(context)
            } catch {
                this.accounts.set(account.index, { platform, network: { http: 'ok', browser: 'failed' } })
                throw new Error('浏览器无法连接微软登录页面。')
            }

            const verify = async isActive => {
                // Inspect a separate tab so a failed check leaves the AI on the current sign-in step.
                const probe = await context.newPage()
                try {
                    const response = await probe.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 20000 })
                    if (!response?.ok() || new URL(probe.url()).hostname !== 'rewards.bing.com') return false
                    if (!(await hasRewardsSession(probe)) || !(await verifyAccountProfile(probe, account.email)))
                        return false
                    const storage = await context.storageState()
                    if (isActive && !isActive()) return false
                    saveStorageState(bot.config.sessionPath, account.email, mobile, storage)
                    return true
                } finally {
                    await probe.close().catch(() => {})
                }
            }

            if (await verify().catch(() => false)) return
            this.accounts.set(account.index, { state: 'waiting', platform, network: { http: 'ok', browser: 'ok' } })
            await this.waitForAI(context, account, platform, verify)
        } finally {
            if (context) await bot.browser.func.closeBrowser(context, account.email, false)
        }
    }

    waitForAI(context, account, platform, verify) {
        return new Promise((resolve, reject) => {
            const expiresAt = Date.now() + CHALLENGE_TIMEOUT_MS
            const finish = error => {
                clearTimeout(timer)
                this.challenge = null
                if (error) reject(error)
                else resolve()
            }
            const timer = setTimeout(() => finish(new Error('AI 登录等待超时，请重新准备登录。')), CHALLENGE_TIMEOUT_MS)
            this.challenge = {
                id: randomUUID(),
                accountIndex: account.index,
                email: account.email,
                platform,
                expiresAt,
                context,
                verify,
                finish,
                busy: false
            }
        })
    }

    describe(challenge = this.challenge) {
        if (!challenge) return null
        const { id, accountIndex, email, platform, expiresAt } = challenge
        return { id, accountIndex, email, platform, expiresAt }
    }

    async interact(id, command) {
        const challenge = this.challenge
        if (!challenge || challenge.id !== id || challenge.expiresAt <= Date.now()) {
            throw failure('LOGIN_CONFLICT', '这次登录已结束或已过期。')
        }
        if (challenge.busy) throw failure('LOGIN_CONFLICT', '上一个登录操作正在执行。')
        challenge.busy = true
        try {
            if (command.action === 'cancel') {
                challenge.finish(new Error('AI 已结束本次登录，请重新准备。'))
                return { cancelled: true }
            }
            if (command.action === 'verify') {
                const isActive = () => this.challenge === challenge && challenge.expiresAt > Date.now()
                if (!(await challenge.verify(isActive).catch(() => false))) {
                    throw failure('LOGIN_CONFLICT', '尚未确认 Rewards 会话和账号身份，请检查登录页面。')
                }
                if (this.challenge !== challenge) throw failure('LOGIN_CONFLICT', '这次登录已过期。')
                challenge.finish()
                return { verified: true }
            }
            const { page, host } = currentPage(challenge.context)
            switch (command.action) {
                case 'view': {
                    const png = await page.screenshot({ timeout: 5000, scale: 'css' })
                    return {
                        ...this.describe(challenge),
                        host,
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
                    await page.mouse.click(x, y)
                    return { ok: true }
                }
                case 'text':
                    if (typeof command.text !== 'string' || !command.text || command.text.length > 1024) break
                    await page.keyboard.insertText(command.text)
                    return { ok: true }
                case 'key':
                    if (
                        !['Enter', 'Tab', 'Shift+Tab', 'Backspace', 'Escape', 'Control+a', 'ArrowDown'].includes(
                            command.key
                        )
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
        }
    }
}
