import { AsyncLocalStorage } from 'node:async_hooks'
import cluster, { Worker } from 'cluster'
import type { BrowserContext, Cookie, Page } from 'patchright'
import pkg from '../package.json'

import type { BrowserFingerprintWithHeaders } from 'fingerprint-generator'

import Browser from './browser/Browser'
import BrowserFunc from './browser/BrowserFunc'
import BrowserUtils from './browser/BrowserUtils'
import { beginOutlookVisit, refreshOutlook } from './browser/Outlook'
import ReactFunc from './browser/ReactFunc'
import type { PageSnapshot } from './browser/ReactFunc'

import { IpcLog, Logger, formatLocalTimestamp } from './logging/Logger'
import Utils, { isBrowserClosedError } from './util/Utils'
import { loadAccounts, loadConfig } from './util/Load'
import { RunTotals, totalRunRounds, type AccountStats } from './util/RunRounds'
import { parseWifiPlan, runWifiGroups, type WifiPlan } from './util/WifiGroups'
import { WifiManager } from './util/WifiManager'
import { closeSessionStore, loadResolvedRegion, saveResolvedRegion } from './util/SessionStore'
import { checkNodeVersion } from './util/Validator'
import { normalizeCountry, resolveAccountLocale } from './util/Locale'
import type { AccountLocale } from './util/Locale'
import { configureHumanize, shouldSkipRunToday, waitForQuietHours, markRunSucceeded } from './util/Humanize'

import { Login } from './browser/auth/Login'
import Activities from './functions/Activities'
import { SearchManager } from './functions/activities/search/SearchManager'

import type { Account } from './interface/Account'
import HttpClient from './util/Http'
import { sendDiscord, flushDiscordQueue } from './logging/Discord'
import { sendNtfy, flushNtfyQueue } from './logging/Ntfy'
import { sendTelegram, flushTelegramQueue } from './logging/Telegram'
import { sendPushPlus, flushPushPlusQueue } from './logging/PushPlus'
import { sendServerChan, flushServerChanQueue } from './logging/ServerChan'
import { sendClawBot, flushClawBotQueue, ensureClawBotReady } from './logging/ClawBot'
import type { DashboardData } from './interface/DashboardData'
import type { AppDashboardData } from './interface/AppDashBoardData'
import type { AppEarnablePoints } from './interface/Points'

interface ExecutionContext {
    isMobile: boolean
    account: Account
}

export interface BrowserSession {
    outlookVisit?: ReturnType<typeof beginOutlookVisit>
    context: BrowserContext
    fingerprint: BrowserFingerprintWithHeaders
}

interface AccountRunResult {
    initialPoints: number
    collectedPoints: number
    skippedForBotWarning?: boolean
    error?: string
}

const executionContext = new AsyncLocalStorage<ExecutionContext>()

export function getCurrentContext(): ExecutionContext {
    const context = executionContext.getStore()
    if (!context) {
        return { isMobile: false, account: {} as Account }
    }
    return context
}

async function flushAllWebhooks(timeoutMs = 5000): Promise<void> {
    await Promise.allSettled([
        flushDiscordQueue(timeoutMs),
        flushNtfyQueue(timeoutMs),
        flushTelegramQueue(timeoutMs),
        flushPushPlusQueue(timeoutMs),
        flushServerChanQueue(timeoutMs),
        flushClawBotQueue(timeoutMs)
    ])
    closeSessionStore()
}

interface UserData {
    userName: string
    geoLocale: string
    langCode: string
    timezoneOffset: string
    initialPoints: number
    currentPoints: number
    gainedPoints: number
}

export class MicrosoftRewardsBot {
    public logger: Logger
    public config
    public utils: Utils
    public activities: Activities = new Activities(this)
    public browser: { func: BrowserFunc; utils: BrowserUtils; react: ReactFunc }

    public mainMobilePage!: Page
    public mainDesktopPage!: Page

    public userData: UserData
    public accountLocale: AccountLocale

    public nextActions: Record<string, string> = {}
    public nextRouterStateTree = ''
    public reactSnapshot: PageSnapshot | null = null
    public reactSnapshots: { mobile: PageSnapshot | null; desktop: PageSnapshot | null } = {
        mobile: null,
        desktop: null
    }
    public searchTopicsCache: { key: string; topics: Promise<string[]> } | null = null

    public accessToken = ''
    public cookies: { mobile: Cookie[]; desktop: Cookie[] }
    private fingerprintMobile?: BrowserFingerprintWithHeaders
    private fingerprintDesktop?: BrowserFingerprintWithHeaders

    get fingerprint(): BrowserFingerprintWithHeaders {
        const ctx = this.isMobile ? this.fingerprintMobile : this.fingerprintDesktop
        return (ctx ?? this.fingerprintMobile ?? this.fingerprintDesktop) as BrowserFingerprintWithHeaders
    }

    private browserFactory: Browser = new Browser(this)
    private accounts: Account[]
    private rounds = 1
    private singleAccount = false
    private wifiSummary?: { skipped: number; notes: string[] }
    private searchManager: SearchManager
    private login = new Login(this)

    public http!: HttpClient

    constructor() {
        this.userData = {
            userName: '',
            geoLocale: 'US',
            langCode: 'en',
            timezoneOffset: '60',
            initialPoints: 0,
            currentPoints: 0,
            gainedPoints: 0
        }
        this.accountLocale = resolveAccountLocale({ langCode: 'en', geoLocale: 'US' })
        this.logger = new Logger(this)
        this.accounts = []
        this.cookies = { mobile: [], desktop: [] }
        this.utils = new Utils()
        this.searchManager = new SearchManager(this)
        this.browser = {
            func: new BrowserFunc(this),
            utils: new BrowserUtils(this),
            react: new ReactFunc(this)
        }
        this.config = loadConfig()
    }

    get isMobile(): boolean {
        return getCurrentContext().isMobile
    }

    get currentAccountEmail(): string | null {
        return getCurrentContext().account?.email || null
    }

    async refreshCurrentRewardsContext(reason: string): Promise<boolean> {
        const context = getCurrentContext()
        const account = context.account
        let page = context.isMobile ? this.mainMobilePage : this.mainDesktopPage
        let recoverySession: BrowserSession | null = null
        let refreshSucceeded = false

        if (!account?.email) {
            this.logger.debug(this.isMobile, 'CONTEXT-REFRESH', `无法刷新奖励上下文 | 原因=${reason} | 账户=不可用`)
            return false
        }

        try {
            this.logger.warn(this.isMobile, 'CONTEXT-REFRESH', `请求失败后正在刷新奖励浏览器上下文 | 原因=${reason}`)

            if (!page || page.isClosed()) {
                recoverySession = await this.browserFactory.createBrowser(account)
                page = await recoverySession.context.newPage()
                if (context.isMobile) {
                    this.mainMobilePage = page
                    this.fingerprintMobile = recoverySession.fingerprint
                } else {
                    this.mainDesktopPage = page
                    this.fingerprintDesktop = recoverySession.fingerprint
                }

                await this.login.login(page, account)
            } else {
                this.nextActions = {}
                this.nextRouterStateTree = ''
                this.reactSnapshot = null
                await this.browser.func.synchronizeActiveBrowserCookies('CONTEXT-REFRESH-COOKIE-SEED', true)
                try {
                    await this.browser.func.bootstrap(page)
                } catch {
                    await this.login.login(page, account)
                }
            }

            await this.browser.func.checkpointActiveSession('CONTEXT-REFRESH')

            const refreshedCookies = await page.context().cookies()
            this.logger.info(
                this.isMobile,
                'CONTEXT-REFRESH',
                `奖励上下文刷新成功 | Cookie数=${refreshedCookies.length}`,
                'green'
            )
            refreshSucceeded = true
            return true
        } catch (error) {
            this.logger.error(
                this.isMobile,
                'CONTEXT-REFRESH',
                `奖励上下文刷新失败 | 原因=${reason} | 信息=${error instanceof Error ? error.message : String(error)}`
            )
            return false
        } finally {
            if (recoverySession) {
                await this.browser.func.closeBrowser(recoverySession.context, account.email, refreshSucceeded)
            }
        }
    }

    async initialize(): Promise<void> {
        this.accounts = loadAccounts()
        this.warnExperimental()
    }

    private warnExperimental(): void {
        const exp = this.config.experimental
        const searchFeatures = [exp.apiSearch && 'apiSearch', exp.apiSearchOnBing && 'apiSearchOnBing'].filter(
            Boolean
        ) as string[]

        if (searchFeatures.length) {
            this.logger.warn(
                'main',
                'EXPERIMENTAL',
                `${searchFeatures.join(' + ')} 已启用 - 这些功能通过 HTTP 执行搜索，不使用真实浏览器。` +
                    `此路径属于实验性且不安全，可能导致你的账户被标记或封禁。` +
                    `如不确定，请在 config.experimental 下禁用。`,
                'redBright'
            )
        }

        if (exp.edgeBrowsing) {
            this.logger.warn(
                'main',
                'EXPERIMENTAL',
                'edgeBrowsing 已启用 - Edge 浏览活动将在后台通过 HTTP 上报。' +
                    '此集成为实验性功能；如表现异常，请在 config.experimental 下禁用。'
            )
        }
    }

    async run(args: string[] = []): Promise<void> {
        if (args.includes('--single')) {
            const target = args[1]?.trim().toLowerCase()
            if (args[0] !== '--single' || args.length !== 2 || !target) {
                throw new Error('用法：npm run start:one -- <账号编号或完整邮箱>')
            }
            const matches = this.accounts.filter(account =>
                /^[1-9]\d*$/.test(target) ? String(account.slot) === target : account.email.toLowerCase() === target
            )
            if (matches.length !== 1) throw new Error('无法唯一确定账号，请检查 .env 中的账号编号或完整邮箱')
            this.accounts = matches
            this.singleAccount = true
        }
        const totalAccounts = this.accounts.length
        const runStartTime = Date.now()

        configureHumanize(this)

        if (!cluster.isPrimary) {
            this.runWorker()
            return
        }

        this.logger.info(
            'main',
            'RUN-START',
            `启动微软奖励脚本 | v${pkg.version} | 账户数: ${totalAccounts} | 集群数: ${this.config.clusters}`
        )

        this.rounds = this.singleAccount ? 1 : totalRunRounds()
        const wifi = parseWifiPlan(this.accounts, this.config.clusters)
        if (!this.singleAccount && shouldSkipRunToday()) {
            this.logger.info(
                'main',
                'RUN-SKIP',
                '今天已成功完成过一次运行，按 humanize.skipWhenCompletedToday 跳过本次运行'
            )
            process.exit(0)
            return
        }
        await waitForQuietHours()
        await ensureClawBotReady(this.config.webhook?.clawbot)

        const totals = new RunTotals()
        const wifiNotes = new Set<string>()
        let failed = false
        for (let round = 1; round <= this.rounds; round++) {
            if (round > 1) await waitForQuietHours()
            if (this.rounds > 1) this.logger.info('main', 'ROUND-START', `开始第 ${round}/${this.rounds} 轮`)

            let stats: AccountStats[]
            if (wifi) {
                const result = await this.runWifiPlan(wifi)
                stats = result.stats
                failed ||= result.failed
                for (const note of result.notes) wifiNotes.add(this.rounds > 1 ? `第 ${round} 轮 | ${note}` : note)
            } else if (!this.singleAccount && this.config.clusters > 1) {
                stats = await this.runMaster()
            } else {
                stats = await this.runTasks(this.accounts)
            }
            totals.addRound(stats)
            if (this.rounds > 1) {
                const success = stats.filter(stat => stat.success).length
                this.logger.info(
                    'main',
                    'ROUND-END',
                    `第 ${round}/${this.rounds} 轮结束 | 成功=${success} | 失败=${stats.length - success} | 跳过=${totalAccounts - stats.length}`
                )
            }
        }

        const summary = totals.summary(this.rounds)
        if (wifi) this.wifiSummary = { skipped: totalAccounts - summary.length, notes: [...wifiNotes] }
        await this.finishRun(summary, runStartTime, failed)
    }

    private async runWifiPlan(plan: WifiPlan) {
        const stats: AccountStats[] = []
        const { results, restoreError } = await runWifiGroups(
            plan,
            new WifiManager(),
            async account => {
                const batch = await this.runWorkerBatch([account])
                stats.push(...batch)
                return batch[0]?.success === true
            },
            (message, warning) => {
                if (warning) this.logger.warn('main', 'WIFI', message)
                else this.logger.info('main', 'WIFI', message)
            }
        )

        const notes = new Set<string>()
        for (const { error } of results) if (error) notes.add(error)
        if (restoreError) notes.add(restoreError)
        return { stats, notes, failed: Boolean(restoreError) || results.some(result => !result.success) }
    }

    private forkTasks(
        chunk: Account[],
        onStats: (stats: AccountStats[]) => void,
        onError: (error: Error, source: Worker) => void
    ): Worker {
        const worker = cluster.fork()
        worker.on('message', (msg: { __ipcLog?: IpcLog; __stats?: AccountStats[] }) => {
            if (msg.__stats) onStats(msg.__stats)
            const log = msg.__ipcLog
            if (!log || typeof log.content !== 'string') return
            const { webhook } = this.config
            const { content, level } = log
            if (webhook.discord?.enabled && webhook.discord.url) sendDiscord(webhook.discord.url, content, level)
            if (webhook.ntfy?.enabled && webhook.ntfy.url) sendNtfy(webhook.ntfy, content, level)
            if (webhook.telegram?.enabled && webhook.telegram.botToken && webhook.telegram.chatId)
                sendTelegram(webhook.telegram, content, level)
        })
        worker.on('error', error => {
            this.logger.error('main', 'CLUSTER-WORKER-ERROR', `worker 进程错误: ${error.message}`)
            onError(error, worker)
        })
        worker.send({ chunk }, error => {
            if (!error) return
            this.logger.error('main', 'CLUSTER-WORKER-ERROR', `worker 任务发送失败: ${error.message}`)
            onError(error, worker)
            worker.kill()
        })
        return worker
    }

    // A round is not complete until the processes owning its browser sessions have exited.
    private async runWorkerBatch(chunk: Account[]): Promise<AccountStats[]> {
        let stats: AccountStats[] = []
        let failure: string | undefined
        try {
            await new Promise<void>((resolve, reject) => {
                const worker = this.forkTasks(
                    chunk,
                    batch => {
                        stats = batch
                    },
                    (error, source) => {
                        failure = error.message
                        if (!source.process.pid) reject(error)
                    }
                )
                worker.once('exit', (code, signal) => {
                    // The worker also exits nonzero for a single failed account in an otherwise successful batch.
                    if (signal || (code !== 0 && !stats.some(stat => !stat.success))) {
                        failure ??= `进程异常退出（${signal ?? code}）`
                    }
                    resolve()
                })
            })
        } catch (error) {
            failure = error instanceof Error ? error.message : String(error)
            this.logger.error('main', 'CLUSTER-WORKER-ERROR', `worker 启动失败: ${failure}`)
        }

        return chunk.map((account, index) => {
            const stat = stats[index]
            if (!stat) {
                return {
                    slot: account.slot,
                    email: account.email,
                    initialPoints: 0,
                    finalPoints: 0,
                    collectedPoints: 0,
                    duration: 0,
                    success: false,
                    error: failure ?? '进程退出，未返回结果'
                }
            }
            if (failure) {
                stat.success = false
                stat.error ??= failure
            }
            return { ...stat, slot: account.slot }
        })
    }

    private async runMaster(): Promise<AccountStats[]> {
        this.logger.info('main', 'CLUSTER-PRIMARY', `主进程已启动 | PID: ${process.pid}`)
        const sharedQueue = this.config.sharedAccountQueue
        const pending = sharedQueue ? [...this.accounts] : []
        const chunks = sharedQueue
            ? pending.splice(0, this.config.clusters).map(account => [account])
            : this.utils.chunkArray(this.accounts, this.config.clusters)
        const stats: AccountStats[] = []
        const runQueue = async (chunk: Account[]) => {
            stats.push(...(await this.runWorkerBatch(chunk)))
            while (pending.length) {
                const next = pending.shift()
                if (next) stats.push(...(await this.runWorkerBatch([next])))
            }
        }

        const workers: Promise<void>[] = []
        for (const [index, chunk] of chunks.entries()) {
            if (!sharedQueue && index > 0) await this.waitBeforeNextAccount(chunk[0]?.email)
            workers.push(runQueue(chunk))
        }
        await Promise.all(workers)
        return stats
    }

    private runWorker(): void {
        void this.logger.info('main', 'CLUSTER-WORKER-START', `worker 已生成 | PID: ${process.pid}`)

        process.on('message', async ({ chunk }: { chunk: Account[] }) => {
            void this.logger.info(
                'main',
                'CLUSTER-WORKER-TASK',
                `worker ${process.pid} 接收到 ${chunk.length} 个账户。`
            )

            try {
                const stats = await this.runTasks(chunk)

                if (process.send) {
                    process.send({ __stats: stats })
                }

                await flushAllWebhooks()
                process.exit(stats.some(stat => !stat.success) ? 1 : 0)
            } catch (error) {
                this.logger.error(
                    'main',
                    'CLUSTER-WORKER-ERROR',
                    `worker 任务崩溃: ${error instanceof Error ? error.message : String(error)}`
                )

                await flushAllWebhooks()
                process.exit(1)
            }
        })
    }

    private buildSummaryMessage(accountStats: AccountStats[], runStartTime: number, hadWorkerFailure: boolean): string {
        const totalCollectedPoints = accountStats.reduce((sum, s) => sum + s.collectedPoints, 0)
        const totalInitialPoints = accountStats.reduce((sum, s) => sum + s.initialPoints, 0)
        const totalFinalPoints = accountStats.reduce((sum, s) => sum + s.finalPoints, 0)
        const totalDurationMinutes = ((Date.now() - runStartTime) / 1000 / 60).toFixed(1)
        const timestamp = formatLocalTimestamp(new Date())

        const lines: string[] = [
            `每日积分摘要 | ${timestamp}`,
            `状态: ${hadWorkerFailure ? '异常' : '完成'}`,
            `账户数: ${accountStats.length + (this.wifiSummary?.skipped ?? 0)}`,
            `总收集积分: +${totalCollectedPoints}`,
            `原始总计: ${totalInitialPoints} → 新总计: ${totalFinalPoints}`,
            `总运行时间: ${totalDurationMinutes}分钟`
        ]

        if (this.wifiSummary) lines.push(this.wifiCounts(accountStats), ...this.wifiSummary.notes)
        if (this.rounds > 1) lines.push(`执行轮数: ${this.rounds}`)

        if (accountStats.length > 0) {
            lines.push('')
            lines.push('账户明细:')
            for (const stat of accountStats) {
                const status = stat.success ? '成功' : '失败'
                const duration = Number.isFinite(stat.duration) ? stat.duration.toFixed(1) : String(stat.duration)
                const error = stat.error ? ` | ${stat.error}` : ''
                lines.push(
                    `${stat.email} | +${stat.collectedPoints} | ${stat.initialPoints}→${stat.finalPoints} | ${duration}秒 | ${status}${error}`
                )
            }
        }

        return lines.join('\n')
    }

    private async sendPushPlusSummary(
        accountStats: AccountStats[],
        runStartTime: number,
        hadWorkerFailure: boolean
    ): Promise<void> {
        const pushplus = this.config?.webhook?.pushplus
        if (!pushplus?.enabled || !pushplus.token) {
            return
        }

        const content = this.buildSummaryMessage(accountStats, runStartTime, hadWorkerFailure)
        await sendPushPlus(pushplus, content)
    }

    private async sendServerChanSummary(
        accountStats: AccountStats[],
        runStartTime: number,
        hadWorkerFailure: boolean
    ): Promise<void> {
        const serverchan = this.config?.webhook?.serverchan
        if (!serverchan?.enabled || !serverchan.sendKey) {
            return
        }

        const content = this.buildSummaryMessage(accountStats, runStartTime, hadWorkerFailure)
        await sendServerChan(serverchan, content)
    }

    private async sendClawBotSummary(
        accountStats: AccountStats[],
        runStartTime: number,
        hadWorkerFailure: boolean
    ): Promise<void> {
        const clawbot = this.config?.webhook?.clawbot
        if (!clawbot?.enabled) {
            return
        }

        const content = this.buildSummaryMessage(accountStats, runStartTime, hadWorkerFailure)
        await sendClawBot(clawbot, content)
    }

    private async runTasks(accounts: Account[]): Promise<AccountStats[]> {
        const accountStats: AccountStats[] = []

        for (const [accountIndex, account] of accounts.entries()) {
            if (accountIndex > 0) {
                await this.waitBeforeNextAccount(account.email)
            }

            const accountStartTime = Date.now()
            const accountEmail = account.email
            this.userData.userName = this.utils.getEmailUsername(accountEmail)
            this.userData.timezoneOffset = String(new Date().getTimezoneOffset())

            try {
                const cachedRegion =
                    account.geoLocale === 'auto' ? loadResolvedRegion(this.config.sessionPath, accountEmail) : undefined
                this.accountLocale = resolveAccountLocale(account, cachedRegion)
                this.userData.langCode = this.accountLocale.language
                this.userData.geoLocale = this.accountLocale.country ?? 'US'

                this.logger.info(
                    'main',
                    'ACCOUNT-START',
                    `开始处理账户: ${accountEmail} | geoLocale: ${account.geoLocale} | locale: ${this.accountLocale.locale}${
                        cachedRegion ? ` | 缓存区域: ${cachedRegion}` : ''
                    }`
                )

                this.http = new HttpClient(account.proxy, {
                    'Accept-Language': this.accountLocale.acceptLanguage
                })

                let flowError: string | undefined
                const result: AccountRunResult | undefined = await this.Main(account).catch(error => {
                    flowError = error instanceof Error ? error.message : String(error)
                    void this.logger.error('main', 'FLOW', `${accountEmail} 的账号流程失败: ${flowError}`)
                    return undefined
                })

                const durationSeconds = ((Date.now() - accountStartTime) / 1000).toFixed(1)

                if (result) {
                    const collectedPoints = result.collectedPoints ?? 0
                    const accountInitialPoints = result.initialPoints ?? 0
                    const accountFinalPoints = accountInitialPoints + collectedPoints

                    if (result.skippedForBotWarning) {
                        accountStats.push({
                            email: accountEmail,
                            initialPoints: accountInitialPoints,
                            finalPoints: accountInitialPoints,
                            collectedPoints: 0,
                            duration: parseFloat(durationSeconds),
                            success: false,
                            error: 'Microsoft bot-score warning detected'
                        })

                        this.logger.warn(
                            'main',
                            'ACCOUNT-SKIP',
                            `跳过账户: ${accountEmail} | 原因=Fraud_UserWarning_BotScore_UX | 持续秒数=${durationSeconds}`
                        )
                    } else {
                        accountStats.push({
                            email: accountEmail,
                            initialPoints: accountInitialPoints,
                            finalPoints: accountFinalPoints,
                            collectedPoints: collectedPoints,
                            duration: parseFloat(durationSeconds),
                            success: !result.error,
                            error: result.error
                        })

                        this.logger.info(
                            'main',
                            'ACCOUNT-END',
                            `账户${result.error ? '存在失败活动' : '完成'}: ${accountEmail} | 获得积分=${collectedPoints} | 原余额=${accountInitialPoints} | 现余额=${accountFinalPoints} | 持续秒数=${durationSeconds}`,
                            result.error ? 'red' : 'green'
                        )
                    }
                } else {
                    const errorDetail =
                        flowError && flowError !== 'undefined'
                            ? flowError.replace(/\r?\n/g, ' ').slice(0, 120)
                            : '流程失败（未捕获到错误详情）'

                    accountStats.push({
                        email: accountEmail,
                        initialPoints: 0,
                        finalPoints: 0,
                        collectedPoints: 0,
                        duration: parseFloat(durationSeconds),
                        success: false,
                        error: errorDetail
                    })
                }
            } catch (error) {
                const durationSeconds = ((Date.now() - accountStartTime) / 1000).toFixed(1)
                this.logger.error(
                    'main',
                    'ACCOUNT-ERROR',
                    `${accountEmail} | 错误=${error instanceof Error ? error.message : String(error)}`
                )

                accountStats.push({
                    email: accountEmail,
                    initialPoints: 0,
                    finalPoints: 0,
                    collectedPoints: 0,
                    duration: parseFloat(durationSeconds),
                    success: false,
                    error: error instanceof Error ? error.message : String(error)
                })
            }
        }

        return accountStats.map((stat, index) => ({ ...stat, slot: accounts[index]?.slot }))
    }

    private wifiCounts(stats: AccountStats[]): string {
        const success = stats.filter(stat => stat.success).length
        return `成功=${success} | 失败=${stats.length - success} | 跳过=${this.wifiSummary?.skipped ?? 0}`
    }

    private async finishRun(accountStats: AccountStats[], runStartTime: number, failed = false): Promise<void> {
        const hadFailure = failed || accountStats.some(s => !s.success)
        const totalCollectedPoints = accountStats.reduce((sum, s) => sum + s.collectedPoints, 0)
        const totalInitialPoints = accountStats.reduce((sum, s) => sum + s.initialPoints, 0)
        const totalFinalPoints = accountStats.reduce((sum, s) => sum + s.finalPoints, 0)
        const totalDurationMinutes = ((Date.now() - runStartTime) / 1000 / 60).toFixed(1)

        this.logger.info(
            'main',
            'RUN-END',
            `${hadFailure ? '账户处理结束，存在失败活动' : '全部账户完成'} | 处理账户数=${accountStats.length} | 获得积分=${totalCollectedPoints} | 原余额=${totalInitialPoints} | 现余额=${totalFinalPoints} | 运行分钟数=${totalDurationMinutes}` +
                (this.wifiSummary ? ` | ${this.wifiCounts(accountStats)}` : '') +
                (this.rounds > 1 ? ` | 执行轮数=${this.rounds}` : ''),
            hadFailure ? 'red' : 'green'
        )

        await this.sendPushPlusSummary(accountStats, runStartTime, hadFailure)
        await this.sendServerChanSummary(accountStats, runStartTime, hadFailure)
        await this.sendClawBotSummary(accountStats, runStartTime, hadFailure)
        await flushAllWebhooks()

        if (!hadFailure && !this.singleAccount) markRunSucceeded()
        process.exit(hadFailure ? 1 : 0)
    }

    private async gapBetweenWorkers(): Promise<void> {
        const delayMs = this.utils.randomDelay(60000, 240000)
        this.logger.debug(this.isMobile, 'FLOW', `大任务间隔等待 | ${Math.round(delayMs / 1000)}秒`)
        await this.utils.wait(delayMs)
    }

    private async waitBeforeNextAccount(nextEmail?: string): Promise<void> {
        const { min, max } = this.config.accountDelay
        const minMs = typeof min === 'number' ? min : this.utils.stringToNumber(min)
        const maxMs = typeof max === 'number' ? max : this.utils.stringToNumber(max)

        if (minMs < 0 || maxMs < 0 || maxMs < minMs) {
            throw new Error('accountDelay must use non-negative values with max greater than or equal to min')
        }

        const delayMs = this.utils.randomNumber(Math.ceil(minMs), Math.floor(maxMs))
        this.logger.info(
            'main',
            'ACCOUNT-DELAY',
            `等待 ${(delayMs / 1000).toFixed(1)} 秒后开始下一个账户${nextEmail ? ` (${nextEmail})` : ''}`
        )
        await this.utils.wait(delayMs)
    }

    async createDesktopSession(account: Account, restoreOutlook = false): Promise<BrowserSession> {
        const session = await this.browserFactory.createBrowser(account, restoreOutlook)
        try {
            this.mainDesktopPage = await session.context.newPage()
            this.fingerprintDesktop = session.fingerprint
            this.logger.info(this.isMobile, 'BROWSER', `桌面浏览器已启动 | ${account.email}`)

            const desktop: BrowserSession = session
            if (restoreOutlook && account.outlook && session.restoredDesktop) {
                this.logger.info(false, 'OUTLOOK', '复用已保存的桌面会话，与 Rewards 并行打开 Outlook')
                desktop.outlookVisit = beginOutlookVisit(session.context)
            }
            await this.login.login(this.mainDesktopPage, account)
            await this.browser.func.checkpointActiveSession('LOGIN-CHECKPOINT')
            this.cookies.desktop = await session.context.cookies()
            return session
        } catch (error) {
            await this.browser.func.closeBrowser(session.context, account.email, false)
            throw error
        }
    }

    async Main(account: Account): Promise<AccountRunResult> {
        const accountEmail = account.email
        this.logger.info('main', 'FLOW', `开始为 ${accountEmail} 创建会话`)

        this.accessToken = ''
        this.cookies = { mobile: [], desktop: [] }
        this.fingerprintMobile = undefined
        this.fingerprintDesktop = undefined
        this.reactSnapshot = null
        this.reactSnapshots = { mobile: null, desktop: null }
        this.searchTopicsCache = null

        const apiSearch = this.config.experimental.apiSearch
        const apiSearchOnBing = this.config.experimental.apiSearchOnBing
        const fullApi = apiSearch && (apiSearchOnBing || !this.config.activities.searchOnBing)
        const needsAppActivities =
            this.config.workers.doDailyCheckIn ||
            this.config.workers.doAppPromotions ||
            this.config.workers.doReadToEarn
        const needsAppAccessToken = this.config.experimental.edgeBrowsing || needsAppActivities
        let checkInError: string | undefined
        const runDailyCheckIn = async (): Promise<boolean> => {
            try {
                return await this.activities.doDailyCheckIn()
            } catch (error) {
                // 已尝试执行（请求已发出）即视为干过活，保留任务间隔；失败状态仍传递至最终汇总
                checkInError = error instanceof Error ? error.message : String(error)
                return true
            }
        }

        let mobileSession: BrowserSession | null = null
        let desktopSession: BrowserSession | null = null
        const edgeBrowsingController = new AbortController()
        let edgeBrowsingTask: Promise<void> | null = null
        let edgeBrowsingFinished = false

        const closeMobileSession = async (): Promise<void> => {
            const session = mobileSession
            if (!session) return
            mobileSession = null

            await executionContext.run({ isMobile: true, account }, async () => {
                await this.browser.func.checkpointActiveSession('PRE-BROWSER-CLOSE')
                await this.browser.func.closeBrowser(session.context, accountEmail)
            })
        }

        const closeDesktopSession = async (): Promise<void> => {
            const session = desktopSession
            if (!session) return
            desktopSession = null

            await executionContext.run({ isMobile: false, account }, async () => {
                await this.browser.func.checkpointActiveSession('PRE-BROWSER-CLOSE')
                await this.browser.func.closeBrowser(session.context, accountEmail)
            })
        }

        try {
            return await executionContext.run({ isMobile: true, account }, async () => {
                mobileSession = await this.browserFactory.createBrowser(account)
                const initialContext: BrowserContext = mobileSession.context
                this.mainMobilePage = await initialContext.newPage()

                this.logger.info('main', 'BROWSER', `移动浏览器已启动 | ${accountEmail}`)

                await this.login.login(this.mainMobilePage, account)

                if (needsAppAccessToken) {
                    try {
                        this.accessToken = await this.login.getAppAccessToken(this.mainMobilePage, accountEmail)
                    } catch (error) {
                        this.logger.error(
                            'main',
                            'FLOW',
                            `获取移动端访问令牌失败: ${error instanceof Error ? error.message : String(error)}`
                        )
                        this.accessToken = ''
                    }
                }

                await this.browser.func.checkpointActiveSession('LOGIN-CHECKPOINT')
                this.cookies.mobile = await initialContext.cookies()
                this.fingerprintMobile = mobileSession.fingerprint

                // Only this startup step visits Outlook. Later desktop tasks and recovery never reopen the mailbox.
                let desktopPrewarmFailed = false
                const hasDesktopTasks =
                    this.config.workers.doPunchCards ||
                    this.config.workers.doVisualSearch ||
                    (this.config.workers.doDesktopSearch && !apiSearch)
                const prewarmDesktop = this.config.prewarmDesktopLogin && hasDesktopTasks
                const visitOutlook =
                    account.outlook === true && !(account.proxy.url && this.config.proxy.ignoreCertificateErrors)
                if (account.outlook && !visitOutlook) {
                    this.logger.warn('main', 'OUTLOOK', '当前代理禁用了证书验证，已跳过邮箱访问')
                }
                if (prewarmDesktop || visitOutlook) {
                    try {
                        await executionContext.run({ isMobile: false, account }, async () => {
                            desktopSession = await this.createDesktopSession(account, visitOutlook)
                            if (visitOutlook) await refreshOutlook(this, desktopSession, account)
                        })
                        // Respect explicit prewarming. Otherwise keep the signed-in Rewards tab for desktop work.
                        if (prewarmDesktop || !hasDesktopTasks) await closeDesktopSession()
                        if (prewarmDesktop) {
                            this.logger.info('main', 'FLOW', '桌面会话预热完成 | 后续桌面阶段将直接复用已保存会话')
                        }
                    } catch (error) {
                        if (prewarmDesktop) {
                            desktopPrewarmFailed = true
                            this.logger.warn(
                                'main',
                                'FLOW',
                                `桌面会话预热失败，本轮跳过桌面阶段，移动端任务继续 | 原因=${
                                    error instanceof Error ? error.message : String(error)
                                }`
                            )
                        } else {
                            this.logger.warn('main', 'OUTLOOK', '本次未能启动桌面会话，跳过邮箱并按原计划继续 Rewards')
                        }
                    }
                }

                if (fullApi) {
                    await closeMobileSession()
                    this.logger.info('main', 'FLOW', '移动端登录浏览器已关闭；继续使用已保存的会话和 HTTP 请求')
                }

                const data: DashboardData = await this.browser.func.getDashboardData()
                const hasBotScoreWarning =
                    Array.isArray(data.dashboard.userWarnings) &&
                    data.dashboard.userWarnings.some(warning => warning?.name === 'Fraud_UserWarning_BotScore_UX')

                if (hasBotScoreWarning) {
                    const availablePoints = data.dashboard.userStatus.availablePoints ?? 0

                    if (!this.config.contintueOnBotWarning) {
                        this.logger.warn(
                            'main',
                            'BOT-WARNING',
                            `Microsoft Rewards 报告 ${accountEmail} 存在机器人评分警告（Fraud_UserWarning_BotScore_UX）。` +
                                '为安全起见将跳过该账户。建议暂停该账户的自动化并等待几天。' +
                                '如仍要继续（不推荐），可设置 "contintueOnBotWarning": true。'
                        )

                        return {
                            initialPoints: availablePoints,
                            collectedPoints: 0,
                            skippedForBotWarning: true
                        }
                    }

                    this.logger.warn(
                        'main',
                        'BOT-WARNING',
                        `Microsoft Rewards 报告 ${accountEmail} 存在机器人评分警告（Fraud_UserWarning_BotScore_UX），但 contintueOnBotWarning=true。` +
                            '按配置继续运行（不推荐）；等待几天才是首选做法。'
                    )
                }

                const profileCountry = normalizeCountry(data.dashboard.userProfile.attributes.country)

                if (account.geoLocale === 'auto') {
                    if (profileCountry) {
                        saveResolvedRegion(this.config.sessionPath, accountEmail, profileCountry)
                    } else {
                        this.logger.warn(
                            'main',
                            'GEO-LOCALE',
                            `Microsoft 个人资料返回了无效的国家/地区；保留 ${
                                this.accountLocale.country ?? 'US fallback'
                            }`
                        )
                    }
                }

                this.accountLocale = resolveAccountLocale(account, profileCountry ?? this.accountLocale.country)
                this.userData.langCode = this.accountLocale.language
                this.userData.geoLocale = this.accountLocale.country ?? 'US'
                this.http.setDefaultHeaders({
                    'Accept-Language': this.accountLocale.acceptLanguage
                })

                let appData: AppDashboardData | null = null

                if (this.accessToken && needsAppActivities) {
                    try {
                        appData = await this.browser.func.getAppDashboardData()
                    } catch (error) {
                        this.logger.warn(
                            'main',
                            'LOGIN-APP',
                            `App 仪表板不可用 - 本次运行将跳过 App 活动 | 信息=${error instanceof Error ? error.message : String(error)}`
                        )
                        this.accessToken = ''
                    }
                }

                this.userData.initialPoints = data.dashboard.userStatus.availablePoints
                this.userData.currentPoints = data.dashboard.userStatus.availablePoints
                const initialPoints = this.userData.initialPoints ?? 0

                const browserEarnable = await this.browser.func.getBrowserEarnablePoints(data)
                let appEarnable: AppEarnablePoints | null = null

                if (this.accessToken && needsAppActivities) {
                    try {
                        appEarnable = await this.browser.func.getAppEarnablePoints()
                    } catch (error) {
                        this.logger.warn(
                            'main',
                            'LOGIN-APP',
                            `App 可赚积分查询失败 - 本次运行将跳过 App 活动 | 信息=${error instanceof Error ? error.message : String(error)}`
                        )
                        this.accessToken = ''
                        appData = null
                    }
                }

                const appAvailable = Boolean(this.accessToken && appData)

                this.logger.info(
                    'main',
                    'POINTS',
                    `今日可赚取 | 移动端: ${browserEarnable.mobileSearchPoints ?? '未提供'} | 浏览器: ${
                        browserEarnable.desktopSearchPoints ?? '未提供'
                    } | App: ${appEarnable?.totalEarnablePoints ?? '未知'} | ${accountEmail} | locale: ${this.accountLocale.locale}`
                )

                const parallel = this.config.searchSettings.parallelSearching
                const doBonus = this.config.workers.doBonusSearches
                const doVisualSearch = this.config.workers.doVisualSearch

                let mobilePoints = 0
                let desktopPoints = 0
                let bonusPoints = 0

                if (this.config.experimental.edgeBrowsing) {
                    edgeBrowsingTask = this.activities
                        .doEdgeBrowsing(data, edgeBrowsingController.signal)
                        .catch(error => {
                            this.logger.error(
                                this.isMobile,
                                'EDGE-BROWSING',
                                `意外的后台任务失败 | 信息=${error instanceof Error ? error.message : String(error)}`
                            )
                        })
                        .finally(() => {
                            edgeBrowsingFinished = true
                        })
                }

                if (fullApi) {
                    if (this.config.ensureStreakProtection) {
                        await this.activities.doEnsureStreakProtection()
                    }
                    if (this.config.workers.doPunchCards) {
                        if (await this.activities.doPunchCardsMobile(data)) await this.gapBetweenWorkers()
                    }
                    if (this.config.workers.doActivateSearchPerk) {
                        if (await this.activities.doActivateSearchPerk(data)) await this.gapBetweenWorkers()
                    }

                    const plan = await this.searchManager.getSearchPoints()
                    const doMobileSearch = plan.doMobile
                    const doDesktopSearch = plan.doDesktop
                    const desktopBrowserNeeded =
                        (this.config.workers.doPunchCards || doVisualSearch) && !desktopPrewarmFailed

                    if (doDesktopSearch && !desktopBrowserNeeded) {
                        this.cookies.desktop = [...this.cookies.mobile]
                        this.fingerprintDesktop = await this.browserFactory.generateFingerprint(false)
                    }

                    if (desktopBrowserNeeded) {
                        await executionContext.run({ isMobile: false, account }, async () => {
                            desktopSession ??= await this.createDesktopSession(account)
                            if (this.config.workers.doPunchCards) await this.activities.doPunchCardsDesktop()
                            if (doVisualSearch) await this.activities.doVisualSearch(data)
                        })
                        await closeDesktopSession()
                    }

                    if (this.config.workers.doDailySet) {
                        if (await this.activities.doDailySet(data)) await this.gapBetweenWorkers()
                    }
                    if (this.config.workers.doMorePromotions) {
                        if (await this.activities.doMorePromotions(data)) await this.gapBetweenWorkers()
                    }
                    if (appAvailable && this.config.workers.doDailyCheckIn) {
                        if (await runDailyCheckIn()) await this.gapBetweenWorkers()
                    }
                    if (appAvailable && this.config.workers.doAppPromotions && appData) {
                        if (await this.activities.doAppPromotions(appData)) await this.gapBetweenWorkers()
                    }
                    if (appAvailable && this.config.workers.doReadToEarn) {
                        if (await this.activities.doReadToEarn(appEarnable?.readToEarn)) await this.gapBetweenWorkers()
                    }

                    if (doMobileSearch) mobilePoints = await this.searchManager.searchMobile(account)
                    if (doBonus) bonusPoints = await this.searchManager.bonusMobile(account)
                    if (doDesktopSearch) desktopPoints = await this.searchManager.searchDesktop(account)
                } else {
                    if (this.config.ensureStreakProtection) {
                        await this.activities.doEnsureStreakProtection()
                    }
                    if (this.config.workers.doDailySet) {
                        if (await this.activities.doDailySet(data)) await this.gapBetweenWorkers()
                    }
                    if (this.config.workers.doActivateSearchPerk) {
                        if (await this.activities.doActivateSearchPerk(data)) await this.gapBetweenWorkers()
                    }
                    if (this.config.workers.doMorePromotions) {
                        if (await this.activities.doMorePromotions(data)) await this.gapBetweenWorkers()
                    }
                    if (appAvailable && this.config.workers.doDailyCheckIn) {
                        if (await runDailyCheckIn()) await this.gapBetweenWorkers()
                    }
                    if (appAvailable && this.config.workers.doAppPromotions && appData) {
                        if (await this.activities.doAppPromotions(appData)) await this.gapBetweenWorkers()
                    }
                    if (appAvailable && this.config.workers.doReadToEarn) {
                        if (await this.activities.doReadToEarn(appEarnable?.readToEarn)) await this.gapBetweenWorkers()
                    }
                    if (this.config.workers.doPunchCards) {
                        if (await this.activities.doPunchCardsMobile(data)) await this.gapBetweenWorkers()
                    }

                    const plan = await this.searchManager.getSearchPoints()
                    const doMobileSearch = plan.doMobile
                    const doDesktopSearch = plan.doDesktop

                    const desktopBrowserNeeded =
                        (this.config.workers.doPunchCards || doVisualSearch || (doDesktopSearch && !apiSearch)) &&
                        !desktopPrewarmFailed

                    if (apiSearch && doDesktopSearch && !desktopBrowserNeeded) {
                        this.cookies.desktop = [...this.cookies.mobile]
                        this.fingerprintDesktop = await this.browserFactory.generateFingerprint(false)
                    }

                    if (parallel && !apiSearch && doMobileSearch && doDesktopSearch && !desktopPrewarmFailed) {
                        await executionContext.run({ isMobile: false, account }, async () => {
                            desktopSession ??= await this.createDesktopSession(account)
                            if (this.config.workers.doPunchCards) await this.activities.doPunchCardsDesktop()
                            if (doVisualSearch) await this.activities.doVisualSearch(data)
                        })

                        const mobileWork = async (): Promise<[number, number]> => {
                            try {
                                const searchPoints = await this.searchManager.searchMobile(account)
                                const extraPoints = doBonus ? await this.searchManager.bonusMobile(account) : 0
                                return [searchPoints, extraPoints]
                            } finally {
                                await closeMobileSession()
                            }
                        }
                        const desktopWork = async (): Promise<number> => {
                            try {
                                return await this.searchManager.searchDesktop(account)
                            } finally {
                                await closeDesktopSession()
                            }
                        }

                        ;[[mobilePoints, bonusPoints], desktopPoints] = await Promise.all([mobileWork(), desktopWork()])
                    } else {
                        if (apiSearch) await closeMobileSession()

                        if (doMobileSearch) mobilePoints = await this.searchManager.searchMobile(account)
                        if (doBonus) bonusPoints = await this.searchManager.bonusMobile(account)

                        if (!apiSearch) await closeMobileSession()

                        if (desktopBrowserNeeded) {
                            await executionContext.run({ isMobile: false, account }, async () => {
                                desktopSession ??= await this.createDesktopSession(account)

                                if (this.config.workers.doPunchCards) await this.activities.doPunchCardsDesktop()
                                if (doVisualSearch) await this.activities.doVisualSearch(data)
                                if (doDesktopSearch && !apiSearch) {
                                    desktopPoints = await this.searchManager.searchDesktop(account)
                                }
                            })
                            await closeDesktopSession()
                        }

                        if (doDesktopSearch && apiSearch) {
                            desktopPoints = await this.searchManager.searchDesktop(account)
                        }
                    }
                }

                this.logger.info(
                    'main',
                    'SEARCH-MANAGER',
                    `搜索汇总 | 移动端=${mobilePoints} | 桌面端=${desktopPoints} | 额外=${bonusPoints} | 总计=${
                        mobilePoints + desktopPoints + bonusPoints
                    }`
                )

                if (this.config.workers.doClaimBonusPoints) {
                    if (this.nextActions.reportClaimAllPoints) await this.gapBetweenWorkers()
                    await this.activities.doClaimBonusPoints()
                }

                if (edgeBrowsingTask) {
                    if (!edgeBrowsingFinished) {
                        this.logger.info(this.isMobile, 'EDGE-BROWSING', '前台活动已完成；正在等待后台 Edge 浏览活动')
                    }
                    await edgeBrowsingTask
                    edgeBrowsingTask = null
                }

                const finalPoints = await this.browser.func.getCurrentPoints()
                const collectedPoints = finalPoints - initialPoints

                this.logger.info(
                    'main',
                    'FLOW',
                    `积分已收集 | 获得积分=${collectedPoints} | 现余额=${finalPoints} | 账户=${accountEmail}`
                )

                return {
                    initialPoints,
                    collectedPoints: collectedPoints || 0,
                    error: checkInError
                }
            })
        } finally {
            if (edgeBrowsingTask) {
                edgeBrowsingController.abort()
                await edgeBrowsingTask
                edgeBrowsingTask = null
            }

            if (mobileSession) {
                try {
                    await closeMobileSession()
                } catch (error) {
                    this.logger.debug(
                        'main',
                        'CLEANUP',
                        `移动端上下文关闭失败 | ${error instanceof Error ? error.message : String(error)}`
                    )
                }
            }

            if (desktopSession) {
                try {
                    await closeDesktopSession()
                } catch (error) {
                    this.logger.debug(
                        'main',
                        'CLEANUP',
                        `桌面端上下文关闭失败 | ${error instanceof Error ? error.message : String(error)}`
                    )
                }
            }
        }
    }
}

export { executionContext }

async function main(): Promise<void> {
    checkNodeVersion()
    const rewardsBot = new MicrosoftRewardsBot()

    process.on('beforeExit', () => {
        void flushAllWebhooks()
    })
    process.on('SIGINT', async () => {
        rewardsBot.logger.warn('main', 'PROCESS', '收到 SIGINT 信号，正在刷新并退出...')
        await flushAllWebhooks()
        process.exit(130)
    })
    process.on('SIGTERM', async () => {
        rewardsBot.logger.warn('main', 'PROCESS', '收到 SIGTERM 信号，正在刷新并退出...')
        await flushAllWebhooks()
        process.exit(143)
    })
    process.on('uncaughtException', async error => {
        if (isBrowserClosedError(error)) {
            rewardsBot.logger.debug(
                'main',
                'UNCAUGHT-EXCEPTION',
                `忽略清理阶段良性的浏览器已关闭错误 | ${error instanceof Error ? error.message : String(error)}`
            )
            return
        }
        rewardsBot.logger.error('main', 'UNCAUGHT-EXCEPTION', error)
        await flushAllWebhooks()
        process.exit(1)
    })
    process.on('unhandledRejection', async reason => {
        if (isBrowserClosedError(reason)) {
            rewardsBot.logger.debug(
                'main',
                'UNHANDLED-REJECTION',
                `忽略清理阶段良性的浏览器已关闭拒绝 | ${reason instanceof Error ? reason.message : String(reason)}`
            )
            return
        }
        rewardsBot.logger.error('main', 'UNHANDLED-REJECTION', reason as Error)
        await flushAllWebhooks()
        process.exit(1)
    })

    try {
        await rewardsBot.initialize()
        await rewardsBot.run(process.argv.slice(2))
    } catch (error) {
        rewardsBot.logger.error('main', 'MAIN-ERROR', error as Error)
        await flushAllWebhooks()
        process.exitCode = 1
    }
}

if (require.main === module) {
    main().catch(async error => {
        const tmpBot = new MicrosoftRewardsBot()
        tmpBot.logger.error('main', 'MAIN-ERROR', error as Error)
        await flushAllWebhooks()
        process.exit(1)
    })
}
