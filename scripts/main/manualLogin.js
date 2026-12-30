/* global window */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { FingerprintGenerator } from 'fingerprint-generator'
import { newInjectedContext } from 'fingerprint-injector'
import ms from 'ms'

import { launchSessionBrowser, personalDbPath, shouldOpenOutlook, useOutlook } from './outlookSession.js'
import {
    buildProxyConfig,
    closeSessionDb,
    ensureSessionSchema,
    findUnknownOptions,
    getDirname,
    getProjectRoot,
    getSessionDbPath,
    loadAccountsFromEnv,
    loadConfig,
    loadResolvedRegionRow,
    loadSessionRow,
    log,
    openSessionDb,
    parseArgs,
    resolveAccountSelector,
    saveSessionRow,
    selectAccount
} from '../utils.js'

const REWARDS_LOGIN_URL = 'https://rewards.bing.com/auth/login'
const REWARDS_HOST = 'rewards.bing.com'
const STABLE_REWARDS_MS = 5000
const POLL_INTERVAL_MS = 250

const MANUAL_CONFIG_ENV_OVERRIDES = [
    { env: 'CONFIG_GLOBAL_TIMEOUT', path: ['globalTimeout'], type: 'string' },
    { env: 'CONFIG_EXPERIMENTAL_BLOCK_MEDIA', path: ['experimental', 'blockMedia'], type: 'bool' },
    {
        env: 'CONFIG_PROXY_IGNORE_CERTIFICATE_ERRORS',
        path: ['proxy', 'ignoreCertificateErrors'],
        type: 'bool'
    }
]

const BROWSER_ARGS = [
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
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
Microsoft Rewards manual login

Usage:
  npm run manual-login -- <number|account-email> [--platform mobile|desktop|both] [--fresh]
  npm run manual-login -- --email <account-email> [--platform mobile|desktop|both] [--fresh]

Options:
  --account     Select ACCOUNT_N_EMAIL by its number in .env.
  --email       Optional named form of the account email.
  --platform    Session to create. Defaults to mobile; "both" opens them sequentially.
  --fresh       Do not restore existing cookies. An enabled saved fingerprint is still reused.
  --help        Show this help.

Examples:
  npm run manual-login -- 3
  npm run manual-login -- 3 --platform both
  npm run manual-login -- user@example.com
  npm run manual-login -- user@example.com --platform desktop
  npm run manual-login -- user@example.com --platform mobile
  npm run manual-login -- --email user@example.com --platform both --fresh

Rewards is saved after five seconds on the dashboard. Mobile saves Rewards only.
With ACCOUNT_N_OUTLOOK=true, choose desktop or both to open Outlook once on desktop.
Check the inbox owner and press Enter in the terminal to save Outlook and close the browser.
`)
}

function failUsage(message) {
    log('ERROR', message)
    printHelp()
    process.exit(1)
}

export function parsePlatforms(value) {
    if (value === undefined) return ['mobile']
    if (typeof value !== 'string' || !value.trim()) {
        throw new Error('--platform requires mobile, desktop, or both after it')
    }

    const platform = value.trim().toLowerCase()
    if (platform === 'mobile') return ['mobile']
    if (platform === 'desktop') return ['desktop']
    if (platform === 'both') return ['mobile', 'desktop']
    throw new Error('--platform must be mobile, desktop, or both')
}

export function isRewardsPage(rawUrl) {
    try {
        const url = new URL(rawUrl)
        const pathname = url.pathname.replace(/\/+$/, '') || '/'
        return url.protocol === 'https:' && url.hostname.toLowerCase() === REWARDS_HOST &&
            !pathname.startsWith('/auth') && pathname !== '/welcome'
    } catch {
        return false
    }
}

function setConfigValue(config, pathParts, value) {
    let current = config
    for (const key of pathParts.slice(0, -1)) {
        if (!current[key] || typeof current[key] !== 'object' || Array.isArray(current[key])) current[key] = {}
        current = current[key]
    }
    current[pathParts.at(-1)] = value
}

export function applyManualConfigEnvOverrides(rawConfig, env = process.env) {
    const config = structuredClone(rawConfig)
    const applied = []

    for (const override of MANUAL_CONFIG_ENV_OVERRIDES) {
        const raw = env[override.env]
        if (raw === undefined || raw === '') continue

        let value = raw
        if (override.type === 'bool') {
            if (raw !== 'true' && raw !== 'false') {
                throw new Error(`${override.env} expects true or false, got '${raw}'.`)
            }
            value = raw === 'true'
        }

        setConfigValue(config, override.path, value)
        applied.push(override.env)
    }

    return { config, applied }
}

export function resolveGlobalTimeoutMs(value) {
    const timeout = typeof value === 'number' ? value : ms(String(value))
    if (!Number.isFinite(timeout) || timeout < 0) {
        throw new Error(`config.globalTimeout must be a non-negative duration, got '${value}'`)
    }
    return timeout
}

function normalizeCountry(value) {
    if (!value) return undefined
    const country = String(value).trim().toUpperCase()
    return /^[A-Z]{2}$/.test(country) ? country : undefined
}

function resolveLocale(account, resolvedCountry) {
    const languageTag = new Intl.Locale(account.langCode || 'en').toString()
    const parsed = new Intl.Locale(languageTag)
    const language = parsed.language.toLowerCase()
    const configuredCountry =
        account.geoLocale.toLowerCase() === 'auto' ? undefined : normalizeCountry(account.geoLocale)
    const country = configuredCountry ?? normalizeCountry(resolvedCountry) ?? normalizeCountry(parsed.region)
    const locale = country ? new Intl.Locale(languageTag, { region: country }).toString() : parsed.toString()
    const acceptedLocales = locale.toLowerCase() === language ? [language] : [locale, language]

    return { locale, acceptedLocales }
}

function fingerprintMatchesLocale(fingerprint, locale) {
    try {
        const navigatorLocale = new Intl.Locale(fingerprint.fingerprint.navigator.language).toString()
        const acceptLanguage = Object.entries(fingerprint.headers).find(
            ([name]) => name.toLowerCase() === 'accept-language'
        )?.[1]
        const headerLocale = acceptLanguage?.split(',')[0]?.trim()

        return (
            navigatorLocale.toLowerCase() === locale.locale.toLowerCase() &&
            new Intl.Locale(headerLocale).toString().toLowerCase() === locale.locale.toLowerCase()
        )
    } catch {
        return false
    }
}

function createFingerprint(isMobile, locale) {
    const hostOs = process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : 'windows'
    return new FingerprintGenerator().getFingerprint({
        devices: isMobile ? ['mobile'] : ['desktop'],
        operatingSystems: isMobile ? ['android'] : [hostOs],
        browsers: [{ name: 'edge' }],
        locales: locale.acceptedLocales
    })
}

function loadStoredSession(dbPath, email, platform, fresh) {
    if (!fs.existsSync(dbPath)) return { storageState: null, fingerprint: null, resolvedCountry: undefined }

    const db = openSessionDb(dbPath, { readonly: true })
    try {
        let session = null
        try {
            session = loadSessionRow(db, email, platform)
        } catch (error) {
            if (!String(error?.message ?? error).includes('no such table: sessions')) throw error
        }
        return {
            storageState: fresh ? null : (session?.storageState ?? null),
            fingerprint: session?.fingerprint ?? null,
            resolvedCountry: loadResolvedRegionRow(db, email)
        }
    } finally {
        closeSessionDb(db)
    }
}

async function waitForStableRewardsPage(page, browser) {
    let stableSince = null
    let lastReportedSecond = -1

    while (browser.isConnected()) {
        if (page.isClosed()) throw new Error('Browser page was closed before login completed')

        if (isRewardsPage(page.url())) {
            if (stableSince === null) {
                stableSince = Date.now()
                lastReportedSecond = 0
                log('INFO', 'Rewards page detected; verifying it remains open for 5 seconds...')
            }

            const elapsed = Date.now() - stableSince
            const elapsedSecond = Math.min(5, Math.floor(elapsed / 1000))
            if (elapsedSecond > lastReportedSecond && elapsedSecond < 5) {
                lastReportedSecond = elapsedSecond
                log('INFO', `Rewards page stable for ${elapsedSecond}/5 seconds`)
            }
            if (elapsed >= STABLE_REWARDS_MS) return
        } else if (stableSince !== null) {
            stableSince = null
            lastReportedSecond = -1
            log('INFO', 'Rewards-page timer reset because navigation continued')
        }

        await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
    }

    throw new Error('Browser was closed before login completed')
}

function saveManualSession(dbPath, email, platform, storageState, fingerprint, persistFingerprint) {
    const sessionDir = path.dirname(dbPath)
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
    try {
        fs.chmodSync(sessionDir, 0o700)
    } catch {}

    const db = openSessionDb(dbPath)
    try {
        ensureSessionSchema(db)
        saveSessionRow(db, email, platform, storageState, fingerprint, persistFingerprint)
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
        closeSessionDb(db)
    }

    try {
        fs.chmodSync(dbPath, 0o600)
    } catch {}
}

export async function withManualBrowser({ account, config, dbPath, platform, fresh }, useBrowser) {
    const isMobile = platform === 'mobile'
    const stored = loadStoredSession(dbPath, account.email, platform, fresh)
    const locale = resolveLocale(account, stored.resolvedCountry)
    const savesFingerprint = isMobile ? account.saveFingerprint.mobile : account.saveFingerprint.desktop
    const canReuseFingerprint =
        savesFingerprint && stored.fingerprint && fingerprintMatchesLocale(stored.fingerprint, locale)
    const fingerprint = canReuseFingerprint ? stored.fingerprint : createFingerprint(isMobile, locale)
    const screen = fingerprint.fingerprint.screen
    const proxy = buildProxyConfig(account)

    if (account.proxy.url && !proxy) {
        throw new Error('Account proxy is configured but invalid (needs proxy URL and port)')
    }

    if (!savesFingerprint) {
        log(
            'WARN',
            `ACCOUNT_N_SAVE_FINGERPRINT_${platform.toUpperCase()} is disabled. Enable it so automated runs reuse this manual-login fingerprint.`
        )
    }

    log('INFO', `Opening ${platform} manual login for ${account.email}`)
    log(
        'INFO',
        `Locale: ${locale.locale} | Proxy: ${proxy ? 'yes' : 'no'} | Existing cookies: ${stored.storageState?.cookies?.length ?? 0}`
    )

    const runningAsRoot = typeof process.getuid === 'function' && process.getuid() === 0
    const sandboxArgs =
        process.platform === 'linux' && runningAsRoot ? ['--no-sandbox', '--disable-setuid-sandbox'] : []
    const ignoreCertificateErrors = Boolean(!account.outlook && proxy && config.proxy?.ignoreCertificateErrors)
    const globalTimeout = resolveGlobalTimeoutMs(config.globalTimeout)
    const certArgs = ignoreCertificateErrors
        ? ['--ignore-certificate-errors', '--ignore-certificate-errors-spki-list', '--ignore-ssl-errors']
        : []

    const browser = await launchSessionBrowser(account.outlook, {
        headless: false,
        ...(proxy ? { proxy } : {}),
        args: [...BROWSER_ARGS, ...sandboxArgs, ...certArgs]
    })

    let interrupted = false
    const stop = async signal => {
        if (interrupted) return
        interrupted = true
        log('WARN', `${signal} received; closing without saving an incomplete login`)
        await browser.close().catch(() => {})
    }
    const onSigInt = () => void stop('SIGINT')
    const onSigTerm = () => void stop('SIGTERM')
    process.once('SIGINT', onSigInt)
    process.once('SIGTERM', onSigTerm)

    try {
        const injected = await newInjectedContext(browser, {
            fingerprint,
            newContextOptions: {
                permissions: [],
                ignoreHTTPSErrors: ignoreCertificateErrors,
                ...(stored.storageState ? { storageState: stored.storageState } : {}),
                ...(isMobile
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
        const context = injected
        context.setDefaultTimeout(globalTimeout)

        if (proxy) {
            await context.addInitScript(() => {
                delete window.RTCPeerConnection
                delete window.webkitRTCPeerConnection
                delete window.RTCDataChannel
            })
        }

        const page = await context.newPage()
        const save = storageState => {
            if (interrupted || page.isClosed()) throw new Error('Manual login was interrupted')
            if (!storageState.cookies.length) throw new Error('The browser had no cookies to save')
            saveManualSession(dbPath, account.email, platform, storageState, fingerprint, savesFingerprint)
        }
        await useBrowser({ browser, page, save, fingerprint })
    } finally {
        process.removeListener('SIGINT', onSigInt)
        process.removeListener('SIGTERM', onSigTerm)
        await browser.close().catch(() => {})
    }
}

export async function openRewardsLogin(page, platform) {
    const inviteUrl = process.env.REWARDS_INVITE_URL?.trim()
    if (platform === 'mobile' && inviteUrl) {
        try {
            const url = new URL(inviteUrl)
            if (url.origin !== 'https://rewards.bing.com' || !/^\/welcome\/?$/.test(url.pathname) || url.username || url.password) {
                throw new Error('Expected a Rewards welcome link')
            }
            await page.goto(url.href, { waitUntil: 'load', timeout: 15000 })
        } catch (error) {
            log('WARN', `Rewards invitation page failed to load, continuing to login: ${error.message}`)
        }
    }
    await page.goto(REWARDS_LOGIN_URL, { waitUntil: 'domcontentloaded' })
}

export async function runPlatform(options, input = process.stdin) {
    const { platform, account, dbPath } = options
    await withManualBrowser(options, async ({ page, browser, save, fingerprint }) => {
        await openRewardsLogin(page, platform)

        log('INFO', 'Complete the Microsoft sign-in manually in the browser window')
        await waitForStableRewardsPage(page, browser)

        const storageState = await page.context().storageState()
        save(storageState)
        log(
            'SUCCESS',
            `Saved ${platform} session for ${account.email} | cookies=${storageState.cookies.length} | origins=${storageState.origins.length}`
        )

        if (shouldOpenOutlook(account.outlook, platform)) {
            log('INFO', '桌面端 Rewards 会话已保存。接下来在同一浏览器登录个人 Outlook。')
            const mailPage = await page.context().newPage()
            const email = account.email.toLowerCase()
            const saveMail = state =>
                saveManualSession(
                    personalDbPath(dbPath),
                    email,
                    platform,
                    state,
                    fingerprint,
                    account.saveFingerprint[platform]
                )
            const saved = await useOutlook({ page: mailPage, save: saveMail }, { email, finishOnSave: true }, input)
            if (!saved) log('WARN', '已跳过 Outlook 保存。Rewards 会话和原有邮箱记录均保留。')
        } else if (account.outlook) {
            log('INFO', '移动端仅保存 Rewards。Outlook 只在桌面端登录。')
        }
    })
}

async function main() {
    const args = parseArgs(process.argv.slice(2), { boolean: ['fresh', 'help', 'h'] })
    if (args.help || args.h) {
        printHelp()
        return
    }

    const unknownOptions = findUnknownOptions(args, ['account', 'email', 'platform', 'fresh', 'help', 'h'])
    if (unknownOptions.length) {
        failUsage(
            `Unknown option${unknownOptions.length === 1 ? '' : 's'}: ${unknownOptions.map(v => `--${v}`).join(', ')}`
        )
    }

    let selector
    let platforms
    try {
        selector = resolveAccountSelector(args)
        platforms = parsePlatforms(args.platform)
    } catch (error) {
        failUsage(error?.message ?? String(error))
    }

    if (args.fresh !== undefined && args.fresh !== true) {
        failUsage('--fresh is a switch and does not accept a value.')
    }

    const accounts = loadAccountsFromEnv(projectRoot)
    const fresh = args.fresh === true
    const { data: fileConfig } = loadConfig(projectRoot)
    const { config, applied: appliedConfigOverrides } = applyManualConfigEnvOverrides(fileConfig)
    const account = selectAccount(accounts, selector)
    if (!account) {
        throw new Error(`No ACCOUNT_N_* block found in .env for ${selector.email}`)
    }

    const { dbPath } = getSessionDbPath(projectRoot, config.sessionPath)

    log('INFO', `Configuration loaded from config.json | CONFIG_* overrides=${appliedConfigOverrides.length}`)
    if (config.headless) {
        log('INFO', 'config.headless=true is overridden because manual login requires a visible browser')
    }
    if (config.experimental?.blockMedia) {
        log('INFO', 'experimental.blockMedia=true is deferred so authentication images and media remain available')
    }

    for (const platform of platforms) {
        await runPlatform({ account, config, dbPath, platform, fresh })
    }

    log('SUCCESS', `Manual login completed for ${account.email}`)
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
    main().catch(error => {
        log('ERROR', `manualLogin failed: ${error?.message ?? error}`)
        process.exitCode = 1
    })
}
