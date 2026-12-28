import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { personal, work, useOutlook } from './outlookSession.js'
import { applyManualConfigEnvOverrides, withManualBrowser } from './manualLogin.js'
import {
    getDirname,
    getProjectRoot,
    loadAccountsFromEnv,
    loadConfig,
    log,
    resolveAccountSelector,
    selectAccount
} from '../utils.js'

function printHelp() {
    console.log(`
npm run outlook -- <账号编号或邮箱> [--fresh] [--work]

  npm run outlook -- 8                  打开 .env 中 ACCOUNT_8_EMAIL 的桌面端邮箱。
  npm run outlook -- 8 --fresh          只补登 Outlook，不更新 Rewards 会话。
  npm run outlook -- user@outlook.com   也可以直接指定邮箱地址。

确认收件箱账号后回到终端按回车保存。默认加载已保存的会话，直接关窗不会保存。
  --account    用 .env 中的账号编号指定邮箱。
  --email      用完整邮箱地址指定邮箱。
  --fresh      忽略已保存的登录状态，保留设备指纹。按回车保存前不会覆盖旧会话。
  --work       使用工作或学校邮箱，单独保存会话。
  --platform   Outlook 仅支持桌面端，默认 desktop。
`)
}

function normalizeOutlookEmail(email) {
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error('请输入有效的邮箱地址')
    return email.toLowerCase()
}

export function parseOutlookArgs(argv) {
    const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            account: { type: 'string' },
            email: { type: 'string' },
            platform: { type: 'string', default: 'desktop' },
            fresh: { type: 'boolean', default: false },
            work: { type: 'boolean', default: false },
            help: { type: 'boolean', short: 'h' }
        }
    })
    if (values.help) return null
    const selector = resolveAccountSelector({ account: values.account, email: values.email, _: positionals })
    if (selector.email) selector.email = normalizeOutlookEmail(selector.email)
    if (values.platform !== 'desktop')
        throw new Error('Outlook 只支持桌面端，请去掉 --platform 参数或使用 --platform desktop。')
    return { ...selector, platform: values.platform, fresh: values.fresh, service: values.work ? work : personal }
}

export function resolveOutlookAccount(accounts, selector) {
    const configured = selectAccount(accounts, selector)
    return {
        email: selector.email ?? normalizeOutlookEmail(configured.email),
        outlook: configured?.outlook,
        langCode: configured?.langCode ?? 'zh-CN',
        geoLocale: configured?.geoLocale ?? 'auto',
        proxy: configured?.proxy ?? {},
        saveFingerprint: configured?.saveFingerprint ?? { desktop: true }
    }
}

async function main() {
    const options = parseOutlookArgs(process.argv.slice(2))
    if (!options) return printHelp()

    const root = getProjectRoot(getDirname(import.meta.url))
    const account = resolveOutlookAccount(loadAccountsFromEnv(root), options)
    const { config } = applyManualConfigEnvOverrides(loadConfig(root).data)
    const dbPath = path.resolve(root, config.sessionPath, options.service.file)
    // Always require valid TLS certificates for the mailbox, including through a proxy.
    const browserConfig = { globalTimeout: config.globalTimeout }
    await withManualBrowser({ ...options, account, config: browserConfig, dbPath }, session =>
        useOutlook(session, { email: account.email, service: options.service })
    )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        log('ERROR', error.message)
        process.exitCode = 1
    })
}
