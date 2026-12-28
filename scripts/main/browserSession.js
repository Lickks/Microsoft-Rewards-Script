/* global window */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { newInjectedContext } from 'fingerprint-injector'
import {
    launchSessionBrowser,
    personalDbPath,
    shouldOpenOutlook,
    withPersonalMailbox
} from './outlookSession.js'
import { navigateOutlook } from '../../src/util/OutlookState.js'
import {
    getDirname,
    getProjectRoot,
    findUnknownOptions,
    log,
    parseArgs,
    resolveAccountSelector,
    loadConfig,
    loadAccountsFromEnv,
    selectAccount,
    buildProxyConfig,
    getSessionDbPath,
    openSessionDb,
    loadSessionRow,
    closeSessionDb,
    setupCleanupHandlers
} from '../utils.js'

const REWARDS_URL = 'https://rewards.bing.com'

const BROWSER_ARGS = [
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-web-authentication-ui',
    '--disable-external-intent-requests',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=WebAuthentication,PasswordManagerOnboarding,PasswordManager,EnablePasswordsAccountStorage,Passkeys,WebAuthenticationProxy,U2F',
    '--disable-save-password-bubble',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding'
]

const __dirname = getDirname(import.meta.url)
const projectRoot = getProjectRoot(__dirname)

function printHelp() {
    console.log(`
Microsoft Rewards saved-session browser

Usage:
  npm run open-session -- <number|account-email> [--outlook] [--platform desktop|mobile]
  npm run open-session -- --email <account-email> [--outlook] [--platform desktop|mobile]

Options:
  --account     Select ACCOUNT_N_EMAIL by its number in .env.
  --email       Optional named form of the account email.
  --outlook     Open Outlook on desktop. ACCOUNT_N_OUTLOOK=true enables this automatically.
  --platform    Prefer desktop by default. Mobile always opens Rewards only.
  --help        Show this help.

Examples:
  npm run open-session -- 3
  npm run open-session -- user@example.com
  npm run open-session -- user@outlook.com --outlook
  npm run open-session -- user@example.com --platform mobile
  npm run open-session -- --email user@example.com --platform desktop
`)
}

export function parseSessionArgs(argv) {
    const args = parseArgs(argv, { boolean: ['outlook', 'help', 'h'] })
    if (args.help || args.h) return null
    const unknown = findUnknownOptions(args, ['account', 'email', 'platform', 'outlook', 'help', 'h'])
    if (unknown.length) throw new Error(`Unknown option: --${unknown[0]}`)
    if (args.outlook !== undefined && args.outlook !== true) throw new Error('--outlook does not accept a value.')

    const platform = args.platform === undefined ? undefined : String(args.platform).trim().toLowerCase()
    if (platform !== undefined && !['desktop', 'mobile'].includes(platform)) {
        throw new Error('--platform requires desktop or mobile.')
    }
    return {
        ...resolveAccountSelector(args),
        platforms: platform ? [platform] : ['desktop', 'mobile'],
        outlook: args.outlook === true
    }
}

async function configureMediaBlocking(context, config) {
    if (!config.experimental?.blockMedia) return

    await context.route('**/*', async route => {
        const resourceType = route.request().resourceType()
        if (resourceType === 'image' || resourceType === 'media') {
            await route.abort()
            return
        }

        await route.fallback()
    })

    log('INFO', 'Media loading disabled (image/media requests blocked; HTTP cache disabled by routing)')
}

export async function openSessionTabs(context, outlook) {
    const rewardsPage = await context.newPage()
    if (!outlook) {
        await rewardsPage.goto(REWARDS_URL, { waitUntil: 'domcontentloaded' })
        return
    }

    // Both tabs share one browser context and a single Microsoft sign-in.
    const mailPage = await context.newPage()
    const navigate = async (page, name, load) => {
        try {
            await load()
        } catch {
            if (!page.isClosed()) log('WARN', `${name} 页面加载未完成，请检查该标签页或刷新重试。`)
        }
    }
    await Promise.all([
        navigate(rewardsPage, 'Rewards', () => rewardsPage.goto(REWARDS_URL, { waitUntil: 'domcontentloaded' })),
        navigate(mailPage, 'Outlook', () => navigateOutlook(mailPage))
    ])
}

export function readBrowserSession(dbPath, email, platforms, { paired = false, outlook = paired } = {}) {
    const db = openSessionDb(dbPath, { readonly: true })
    try {
        for (const platform of platforms) {
            let row
            try {
                row = loadSessionRow(db, email, platform)
            } catch {
                log('WARN', `Could not read ${platform} session.`)
                continue
            }
            if (!row?.storageState && (outlook || !row?.fingerprint)) continue
            const session = { ...row, platform, openOutlook: shouldOpenOutlook(outlook, platform) }
            if (!session.openOutlook || !paired) return session

            const mailPath = personalDbPath(dbPath)
            if (!fs.existsSync(mailPath)) return session
            let mailDb
            try {
                mailDb = openSessionDb(mailPath, { readonly: true })
                const mail = loadSessionRow(mailDb, email.toLowerCase(), 'desktop')
                if (mail?.storageState) {
                    session.storageState = withPersonalMailbox(row.storageState, mail.storageState)
                }
            } catch {
                log('WARN', '无法恢复桌面端 Outlook 会话，将尝试微软单点登录。')
            } finally {
                if (mailDb) closeSessionDb(mailDb)
            }
            return session
        }
    } finally {
        closeSessionDb(db)
    }
}

async function main() {
    let options
    try {
        options = parseSessionArgs(process.argv.slice(2))
    } catch (error) {
        log('ERROR', error.message)
        process.exitCode = 1
        return printHelp()
    }
    if (!options) return printHelp()

    const { data: config } = loadConfig(projectRoot)
    const account = selectAccount(loadAccountsFromEnv(projectRoot), options)
    const accountEmail = account?.email ?? options.email
    const outlook = options.outlook || account?.outlook === true
    if (!account) log('WARN', `No ACCOUNT_N_* block found in .env for ${accountEmail} - opening without a proxy`)
    const { dbPath, exists } = getSessionDbPath(projectRoot, config.sessionPath)
    const session =
        exists && readBrowserSession(dbPath, accountEmail, options.platforms, { outlook, paired: account?.outlook })

    if (!session) {
        const hint = account
            ? `请先运行 npm run manual-login -- ${account.slot} --platform ${options.platforms[0]}`
            : '请先检查 .env 中的邮箱配置。'
        throw new Error(`未找到对应的 Rewards 会话。${hint}`)
    }

    const { storageState, fingerprint, platform, openOutlook } = session
    const isMobile = platform === 'mobile'
    if (isMobile && outlook) {
        log('INFO', '移动端仅打开 Rewards。要同时打开 Outlook，请使用桌面端会话。')
    }
    const useInjector = Boolean(fingerprint)
    const cookieCount = storageState?.cookies?.length ?? 0
    const screen = fingerprint?.fingerprint?.screen
    const userAgent = fingerprint?.fingerprint?.navigator?.userAgent || fingerprint?.fingerprint?.userAgent || null

    const proxy = account ? buildProxyConfig(account) : null
    if (account?.proxy?.url && (!proxy || !proxy.server)) {
        log('ERROR', 'Account proxy is configured but invalid (needs proxy url + port)')
        process.exit(1)
    }

    log('INFO', `Session: ${accountEmail} (${platform})`)
    log('INFO', '  Engine: Chromium')
    log('INFO', `  Cookies: ${cookieCount}`)
    log('INFO', `  Fingerprint: ${fingerprint ? 'Yes' : 'No'}`)
    log('INFO', `  Fingerprint injector: ${useInjector ? 'Yes' : 'No (real browser)'}`)
    log('INFO', `  User-Agent: ${userAgent || 'Default'}`)
    log('INFO', `  Proxy: ${proxy ? 'Yes' : 'No'}`)
    log('INFO', `  Updated: ${session.updatedAt ? new Date(session.updatedAt).toISOString() : 'unknown'}`)
    log('INFO', 'Launching browser...')

    const runningAsRoot = typeof process.getuid === 'function' && process.getuid() === 0
    const sandboxArgs =
        process.platform === 'linux' && runningAsRoot ? ['--no-sandbox', '--disable-setuid-sandbox'] : []
    const ignoreCertificateErrors = Boolean(!outlook && proxy && config.proxy?.ignoreCertificateErrors)
    const certArgs = ignoreCertificateErrors
        ? ['--ignore-certificate-errors', '--ignore-certificate-errors-spki-list', '--ignore-ssl-errors']
        : []

    const browser = await launchSessionBrowser(outlook, {
        headless: false,
        ...(proxy ? { proxy } : {}),
        args: [...BROWSER_ARGS, ...sandboxArgs, ...certArgs]
    })

    let context
    if (useInjector && fingerprint) {
        context = await newInjectedContext(browser, {
            fingerprint,
            newContextOptions: {
                permissions: [],
                ignoreHTTPSErrors: ignoreCertificateErrors,
                ...(storageState ? { storageState } : {}),
                ...(isMobile && screen
                    ? {
                          isMobile: true,
                          hasTouch: true,
                          deviceScaleFactor: screen.devicePixelRatio,
                          viewport: { width: screen.width, height: screen.height },
                          screen: { width: screen.width, height: screen.height }
                      }
                    : {})
            }
        })
        log('SUCCESS', 'Fingerprint injected into browser context')
    } else {
        context = await browser.newContext({
            permissions: [],
            ignoreHTTPSErrors: ignoreCertificateErrors,
            ...(storageState ? { storageState } : {}),
            ...(isMobile
                ? {
                      isMobile: true,
                      hasTouch: true,
                      ...(userAgent ? { userAgent } : {}),
                      ...(screen
                          ? {
                                deviceScaleFactor: screen.devicePixelRatio,
                                viewport: { width: screen.width, height: screen.height },
                                screen: { width: screen.width, height: screen.height }
                            }
                          : { viewport: { width: 375, height: 667 } })
                  }
                : {})
        })
    }

    if (proxy) {
        await context.addInitScript(() => {
            delete window.RTCPeerConnection
            delete window.webkitRTCPeerConnection
            delete window.RTCDataChannel
        })
    }

    setupCleanupHandlers(async () => {
        if (browser?.isConnected?.()) {
            await browser.close()
        }
    })

    if (!openOutlook) await configureMediaBlocking(context, config)
    else log('INFO', '将用同一会话打开 Rewards 和 Outlook。若微软提示验证，请在邮箱标签页完成。')
    await openSessionTabs(context, openOutlook)
    log('INFO', 'Press Ctrl+C to close.')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        log('ERROR', 'browserSession failed:', error?.message ?? error)
        process.exit(1)
    })
}
