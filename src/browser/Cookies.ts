import type { Cookie } from 'patchright'

// Browser storage uses a leading dot for cookies shared with subdomains.
export function cookiesForUrl(cookies: Cookie[], targetUrl: string): Cookie[] {
    const url = new URL(targetUrl)
    const host = url.hostname.toLowerCase()
    const requestPath = url.pathname || '/'
    const now = Date.now() / 1000

    return cookies
        .filter(cookie => {
            if (cookie.expires !== -1 && cookie.expires <= now) return false
            if (cookie.secure && url.protocol !== 'https:') return false

            const domain = cookie.domain.toLowerCase()
            if (domain.startsWith('.')) {
                if (host !== domain.slice(1) && !host.endsWith(domain)) return false
            } else if (host !== domain) return false

            const cookiePath = cookie.path || '/'
            if (!requestPath.startsWith(cookiePath)) return false
            if (
                requestPath.length > cookiePath.length &&
                !cookiePath.endsWith('/') &&
                requestPath.charAt(cookiePath.length) !== '/'
            )
                return false

            return true
        })
        .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))
}

export function mergeResponseCookies(
    current: Cookie[],
    requestUrl: string,
    setCookieHeader: string[] | string
): Cookie[] {
    const rawCookies = Array.isArray(setCookieHeader) ? setCookieHeader : splitCombinedSetCookieHeader(setCookieHeader)

    const updated = [...current]
    let changed = false

    for (const raw of rawCookies) {
        const parsed = parseSetCookie(raw, requestUrl)
        if (!parsed) continue

        const keyMatches = (cookie: Cookie) =>
            cookie.name === parsed.cookie.name &&
            cookie.domain === parsed.cookie.domain &&
            cookie.path === parsed.cookie.path
        const index = updated.findIndex(keyMatches)

        if (parsed.remove) {
            if (index >= 0) {
                updated.splice(index, 1)
                changed = true
            }
            continue
        }

        if (index >= 0) {
            if (JSON.stringify(updated[index]) !== JSON.stringify(parsed.cookie)) {
                updated[index] = parsed.cookie
                changed = true
            }
        } else {
            updated.push(parsed.cookie)
            changed = true
        }
    }

    return changed ? updated : current
}

function parseSetCookie(raw: string, requestUrl: string): { cookie: Cookie; remove: boolean } | null {
    const parts = raw.split(';').map(part => part.trim())
    const first = parts.shift()
    if (!first) return null

    const equals = first.indexOf('=')
    if (equals <= 0) return null

    const request = new URL(requestUrl)
    const name = first.slice(0, equals).trim()
    const value = first.slice(equals + 1)
    let domain = request.hostname
    let cookiePath = defaultCookiePath(request.pathname)
    let expires = -1
    let secure = false
    let httpOnly = false
    let sameSite: Cookie['sameSite'] = 'Lax'
    let maxAge: number | undefined

    for (const attribute of parts) {
        const separator = attribute.indexOf('=')
        const attributeName = (separator < 0 ? attribute : attribute.slice(0, separator)).trim().toLowerCase()
        const attributeValue = separator < 0 ? '' : attribute.slice(separator + 1).trim()

        if (attributeName === 'domain' && attributeValue) {
            const scope = attributeValue.toLowerCase().replace(/^\./, '')
            if (!scope.includes('.') || scope.startsWith('.') || scope.endsWith('.')) return null
            if (request.hostname !== scope && !request.hostname.endsWith(`.${scope}`)) return null
            domain = `.${scope}`
        } else if (attributeName === 'path' && attributeValue.startsWith('/')) cookiePath = attributeValue
        else if (attributeName === 'secure') secure = true
        else if (attributeName === 'httponly') httpOnly = true
        else if (attributeName === 'expires' && attributeValue) {
            const parsed = Date.parse(attributeValue)
            if (Number.isFinite(parsed)) expires = parsed / 1000
        } else if (attributeName === 'max-age' && /^-?\d+$/.test(attributeValue)) {
            maxAge = Number(attributeValue)
        } else if (attributeName === 'samesite') {
            const normalized = attributeValue.toLowerCase()
            if (normalized === 'strict') sameSite = 'Strict'
            else if (normalized === 'none') sameSite = 'None'
            else sameSite = 'Lax'
        }
    }

    if (name.startsWith('__Host-') && (!secure || domain.startsWith('.') || cookiePath !== '/')) return null
    if (name.startsWith('__Secure-') && !secure) return null
    if (sameSite === 'None' && !secure) return null
    const now = Date.now() / 1000
    if (maxAge !== undefined) expires = now + Math.max(0, maxAge)
    const remove = expires !== -1 && expires <= now

    return {
        cookie: { name, value, domain, path: cookiePath, expires, httpOnly, secure, sameSite },
        remove
    }
}

function defaultCookiePath(pathname: string): string {
    if (!pathname || !pathname.startsWith('/') || pathname === '/') return '/'
    const lastSlash = pathname.lastIndexOf('/')
    return lastSlash <= 0 ? '/' : pathname.slice(0, lastSlash)
}

function splitCombinedSetCookieHeader(header: string): string[] {
    return header
        .split(/,(?=\s*[^;,=\s]+=[^;,]*)/g)
        .map(value => value.trim())
        .filter(Boolean)
}
