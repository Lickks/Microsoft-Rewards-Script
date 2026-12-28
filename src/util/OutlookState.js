// @ts-check
// The manual login scripts also use these filters before TypeScript has been built.
/** @typedef {import('./SessionStore').StorageState} StorageState */

const personal = { hosts: ['outlook.live.com'], file: 'outlook.db' }
const work = {
    hosts: ['outlook.office.com', 'outlook.office365.com', 'outlook.cloud.microsoft'],
    file: 'outlook-work.db'
}

function outlookUrl(service = personal) {
    return 'https://' + service.hosts[0] + '/mail/'
}

/** @param {import('patchright').Page} page */
async function navigateOutlook(page, timeout = 90000) {
    await page.goto(outlookUrl(), { waitUntil: 'domcontentloaded', timeout })
}

/** @param {string} rawUrl */
function isMailbox(rawUrl, service = personal) {
    const url = new URL(rawUrl)
    return (
        url.protocol === 'https:' &&
        !url.port &&
        service.hosts.includes(url.hostname) &&
        /^\/mail(?:\/|$)/i.test(url.pathname)
    )
}

/** @param {StorageState['cookies'][number]} cookie */
const isMailCookie = cookie => personal.hosts.includes(cookie.domain.replace(/^\./, ''))
const mailOrigin = new URL(outlookUrl()).origin

/** @param {StorageState} state */
function withoutPersonalMailbox(state) {
    return {
        cookies: state.cookies.filter(cookie => !isMailCookie(cookie)),
        origins: state.origins.filter(entry => entry.origin !== mailOrigin)
    }
}

// Only the Rewards session supplies the shared Microsoft sign-in in a paired browser.
/**
 * @param {StorageState} rewards
 * @param {StorageState} mailbox
 */
function withPersonalMailbox(rewards, mailbox) {
    const base = withoutPersonalMailbox(rewards)
    return {
        cookies: [...base.cookies, ...mailbox.cookies.filter(isMailCookie)],
        origins: [...base.origins, ...mailbox.origins.filter(entry => entry.origin === mailOrigin)]
    }
}

// Neither the Rewards site nor links opened from messages belong in the mailbox database.
/** @param {StorageState} state */
function mailboxState(state, service = personal) {
    const hosts = [...service.hosts, 'login.live.com', 'login.microsoftonline.com']
    const cookies = state.cookies.filter(cookie => {
        const domain = cookie.domain.replace(/^\./, '')
        return hosts.some(host => host === domain || host.endsWith('.' + domain))
    })
    const origins = state.origins.filter(({ origin }) => hosts.some(host => origin === 'https://' + host))
    return { cookies, origins }
}

module.exports = {
    personal,
    work,
    outlookUrl,
    navigateOutlook,
    isMailbox,
    mailboxState,
    withPersonalMailbox,
    withoutPersonalMailbox
}
