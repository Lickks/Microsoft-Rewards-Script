import path from 'node:path'
import { createInterface } from 'node:readline'
import { log } from '../utils.js'
import { launchSessionBrowser as launch } from '../../src/browser/SessionBrowser.js'
import {
    personal,
    work,
    outlookUrl,
    isMailbox,
    mailboxState,
    withPersonalMailbox
} from '../../src/util/OutlookState.js'

export { personal, work, outlookUrl, withPersonalMailbox }

export function personalDbPath(rewardsDbPath) {
    return path.join(path.dirname(rewardsDbPath), personal.file)
}

export function shouldOpenOutlook(enabled, platform) {
    return enabled === true && platform === 'desktop'
}

export function launchSessionBrowser(allowChromeFallback, options) {
    return launch(allowChromeFallback, options, message => log('WARN', message))
}

export async function useOutlook(
    { page, save },
    { email, service = personal, finishOnSave = false },
    input = process.stdin
) {
    await page.goto(outlookUrl(service), { waitUntil: 'domcontentloaded' }).catch(() => {
        if (!page.isClosed()) log('WARN', 'Outlook 尚未加载完成，请在浏览器中检查或刷新页面。')
    })
    if (page.isClosed()) return

    log('INFO', `确认已进入 ${email} 的收件箱，然后回到终端按回车保存。关闭邮箱页不会自动保存。`)
    const context = page.context()
    const lines = createInterface({ input, terminal: false })
    const stop = () => lines.close()
    page.once('close', stop)
    try {
        for await (const line of lines) {
            if (line.trim() || page.isClosed()) continue
            // Sign-in sometimes opens the mailbox in a new tab.
            const mailboxes = context.pages().filter(tab => isMailbox(tab.url(), service))
            if (mailboxes.length !== 1) {
                log('WARN', '请在此浏览器中只保留一个对应的 Outlook 收件箱标签页，再按回车。')
                continue
            }

            // The account flyout exposes the address only on some Outlook layouts.
            const [mailbox] = mailboxes
            const [address] = await mailbox.locator('#mectrl_currentAccount_secondary').allTextContents()
            if (address?.includes('@') && address.trim().toLowerCase() !== email) {
                log('WARN', '页面显示的账号与指定邮箱不一致，未保存。请切换到正确的账号。')
                continue
            }
            const state = mailboxState(await context.storageState(), service)
            if (page.isClosed()) return
            if (mailbox.isClosed() || !isMailbox(mailbox.url(), service) || !state.cookies.length) {
                log('WARN', '未取得可保存的邮箱会话，请确认已登录并重新按回车。')
                continue
            }
            save(state)
            if (finishOnSave) {
                log('SUCCESS', 'Outlook 会话已保存，正在关闭登录窗口。')
                return true
            }
            log('SUCCESS', 'Outlook 会话已保存。可以继续使用邮箱，或关闭原窗口退出。')
        }
    } finally {
        page.off('close', stop)
        lines.close()
    }
}
