import { log } from './lib.js'

const CALLBACK_ORIGIN = 'https://rewards.bing.com'
const CALLBACK_PATH = '/auth/callback'
const LOGIN_ORIGIN = 'https://login.live.com'
const SUBMIT_PATH = '/ppsecure/post.srf'

export function submitRewardsCallback({ loginOrigin, submitPath, callbackOrigin, callbackPath }) {
    const { document, location, HTMLFormElement } = globalThis
    if (location.origin !== loginOrigin || location.pathname.toLowerCase() !== submitPath) return false
    if (document.readyState !== 'complete' || document.body?.innerText.trim()) return false

    const form = document.forms.length === 1 && document.forms[0]
    if (!form || form.method.toLowerCase() !== 'post' || (form.target && form.target !== '_self')) return false
    const target = new URL(form.action)
    if (target.origin !== callbackOrigin || target.pathname !== callbackPath || target.username || target.password) {
        return false
    }

    const fields = Array.from(form.elements)
    if (!fields.every(field => field.tagName === 'INPUT' && field.type === 'hidden')) return false
    if (!fields.some(field => field.name === 'code') || !fields.some(field => field.name === 'state')) return false

    HTMLFormElement.prototype.submit.call(form)
    return true
}

export function observeObscuraRewardsCallback(context, label) {
    const attempted = new WeakSet()
    const timers = new Map()

    function pageFor(request) {
        try {
            const frame = request.frame()
            const page = frame.page()
            return frame === page.mainFrame() ? page : undefined
        } catch {
            return undefined
        }
    }

    function recordNativeCallback(request) {
        if (!request.isNavigationRequest() || request.method() !== 'POST') return
        const url = new URL(request.url())
        if (url.origin !== CALLBACK_ORIGIN || url.pathname !== CALLBACK_PATH) return
        const page = pageFor(request)
        if (page) attempted.add(page)
    }

    function watchSignInResponse(response) {
        const request = response.request()
        if (!response.ok() || !request.isNavigationRequest() || request.method() !== 'POST') return
        const url = new URL(response.url())
        if (url.origin !== LOGIN_ORIGIN || url.pathname.toLowerCase() !== SUBMIT_PATH) return
        const page = pageFor(request)
        if (!page || attempted.has(page)) return

        clearTimeout(timers.get(page))
        timers.set(
            page,
            setTimeout(async () => {
                timers.delete(page)
                if (page.isClosed() || attempted.has(page)) return
                try {
                    const submitted = await page.evaluate(submitRewardsCallback, {
                        loginOrigin: LOGIN_ORIGIN,
                        submitPath: SUBMIT_PATH,
                        callbackOrigin: CALLBACK_ORIGIN,
                        callbackPath: CALLBACK_PATH
                    })
                    if (submitted) {
                        attempted.add(page)
                        log('INFO', '[LOGIN-CALLBACK]', label, '已继续提交微软返回的 Rewards 回传表单。')
                    }
                } catch {
                    // The original page may have navigated while it was being checked.
                }
            }, 3000)
        )
    }

    context.on('request', recordNativeCallback)
    context.on('response', watchSignInResponse)
    context.once('close', () => {
        for (const timer of timers.values()) clearTimeout(timer)
        context.off('request', recordNativeCallback)
        context.off('response', watchSignInResponse)
    })
}
