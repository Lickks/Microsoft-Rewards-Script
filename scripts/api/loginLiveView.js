import { EventEmitter } from 'node:events'
import { log } from './lib.js'

const FRAME_INTERVAL_MS = 80
const SLOW_REQUEST_MS = 8000
const SIGN_IN_HOSTS = new Set(['login.live.com', 'account.live.com', 'login.microsoftonline.com'])
const SIGN_IN_ACTION = /(?:credential|ppsecure\/post|login|one.?time.?code|proof|sastatus|sas\/)/i

export class LoginLiveView extends EventEmitter {
    constructor(context, getPage, label) {
        super()
        this.context = context
        this.getPage = getPage
        this.label = label
        this.capture = null
        this.frameId = 0
        this.frame = null
        this.network = null
        this.pending = null
        this.routeCheck = null
        this.verifying = false
        this.closed = false

        context.on('page', this.onPage)
        context.on('request', this.onRequest)
        context.on('response', this.onResponse)
        context.on('requestfailed', this.onRequestFailed)
    }

    onPage = page => {
        if (this.verifying || !this.capture) return
        const controller = () => {
            if (!this.closed && !this.verifying && this.getPage()?.page === page) {
                page.off('framenavigated', controller)
                void this.open(page).catch(() => this.emit('unavailable'))
            }
        }
        page.on('framenavigated', controller)
        controller()
    }

    async click(page, x, y) {
        await page.mouse.click(x, y)
        await page
            .evaluate(
                ({ x, y }) => {
                    const document = globalThis.document
                    const hit = document.elementFromPoint(x, y)
                    if (!hit || hit.closest('a, button, [role="button"]')) return

                    // Some engines leave focus on a label or its field wrapper.
                    const label = hit.closest('label')
                    const input =
                        label?.control ??
                        (label?.htmlFor ? document.getElementById(label.htmlFor) : null) ??
                        hit.closest('.fui-Input')?.querySelector('input:not([type="hidden"])')
                    if (
                        input?.matches?.('input:not([type="hidden"]):not(:disabled), textarea:not(:disabled)') &&
                        document.activeElement !== input
                    ) {
                        input.focus({ preventScroll: true })
                    }
                },
                { x, y }
            )
            .catch(() => {})
    }

    async open(page) {
        if (this.capture?.page === page) return this.capture.ready
        this.stopCapture()
        const viewport = page.viewportSize()
        if (!viewport) throw new Error('无法获取登录窗口大小。')
        const capture = { page, viewport, pendingAcks: [] }
        this.capture = capture
        capture.ready = this.startCapture(capture).catch(error => {
            if (this.capture === capture) this.stopCapture()
            throw error
        })
        return capture.ready
    }

    async startCapture(capture) {
        const { page, viewport } = capture
        const client = await this.context.newCDPSession(page)
        if (this.closed || this.capture !== capture) return client.detach().catch(() => {})
        capture.client = client
        capture.onNavigation = frame => {
            if (frame !== page.mainFrame() || this.verifying || this.getPage()) return
            this.frame = null
            this.emit('unavailable')
        }
        page.on('framenavigated', capture.onNavigation)
        client.on('Page.screencastFrame', ({ data, sessionId }) => {
            if (this.getPage()?.page !== page) {
                void client.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
                return
            }
            capture.image = data
            capture.pendingAcks.push(sessionId)
            capture.timer ??= setTimeout(() => {
                capture.timer = null
                const acknowledgements = capture.pendingAcks.splice(0)
                const current = this.getPage()
                if (this.capture === capture && current?.page === page) {
                    this.frame = { host: current.host, viewport, frame: { image: capture.image, id: ++this.frameId } }
                    this.emit('frame', this.frame)
                }
                capture.image = null
                for (const id of acknowledgements) {
                    void client.send('Page.screencastFrameAck', { sessionId: id }).catch(() => {})
                }
            }, FRAME_INTERVAL_MS)
        })
        await client.send('Page.startScreencast', {
            format: 'jpeg',
            quality: 75,
            maxWidth: viewport.width,
            maxHeight: viewport.height
        })
    }

    stopCapture() {
        if (!this.capture) return
        clearTimeout(this.capture.timer)
        if (this.capture.onNavigation) this.capture.page.off('framenavigated', this.capture.onNavigation)
        void this.capture.client?.detach().catch(() => {})
        this.capture = null
        this.frame = null
    }

    onRequest = request => {
        if (this.verifying || request.method() !== 'POST') return
        const url = new URL(request.url())
        if (!SIGN_IN_HOSTS.has(url.hostname) || !SIGN_IN_ACTION.test(url.pathname)) return
        try {
            if (request.frame().page() !== this.getPage()?.page) return
        } catch {
            return
        }
        clearTimeout(this.pending?.timer)
        const pending = {
            request,
            host: url.hostname,
            started: performance.now(),
            checkRoute: /\/GetCredentialType\.srf$/i.test(url.pathname)
        }
        this.pending = pending
        this.report({ host: pending.host, state: 'pending' })
        pending.timer = setTimeout(() => this.reportRequest(pending, { state: 'slow' }), SLOW_REQUEST_MS)
    }

    onResponse = response => {
        if (response.request() !== this.pending?.request) return
        const status = response.status()
        this.finishRequest({ state: status >= 400 ? 'failed' : 'received', status })
    }

    onRequestFailed = request => {
        if (request !== this.pending?.request) return
        const errorText = request.failure()?.errorText
        const error = /^net::ERR_[A-Z0-9_]+$/.test(errorText) ? errorText : undefined
        this.finishRequest({ state: 'failed', error })
    }

    finishRequest(result) {
        const pending = this.pending
        clearTimeout(pending.timer)
        this.pending = null
        this.reportRequest(pending, result)
        if (pending.checkRoute && result.state === 'received') this.scheduleRouteCheck()
    }

    scheduleRouteCheck() {
        clearTimeout(this.routeCheck)
        const frameAtResponse = this.frameId
        this.routeCheck = setTimeout(async () => {
            if (this.closed || this.verifying) return
            const current = this.getPage()
            if (!current) return
            const form = await current.page
                .evaluate(() => {
                    const route = globalThis.document.querySelector('[data-testid="routeAnimationFluent"]')
                    return {
                        emailField: Boolean(globalThis.document.querySelector('input[type="email"]')),
                        opacity: route ? globalThis.getComputedStyle(route).opacity : null
                    }
                })
                .catch(() => null)
            if (this.closed || this.verifying || this.getPage()?.page !== current.page) return
            log(
                'INFO',
                '[LOGIN-ROUTE]',
                this.label,
                JSON.stringify({
                    host: current.host,
                    form,
                    frameAtResponse,
                    latestFrame: this.frameId
                })
            )
        }, 3000)
    }

    reportRequest(pending, result) {
        const elapsedMs = Math.round(performance.now() - pending.started)
        this.report({ host: pending.host, elapsedMs, ...result })
        log(result.state === 'received' ? 'INFO' : 'WARN', '[LOGIN-LIVE]', this.label, JSON.stringify(this.network))
    }

    report(network) {
        this.network = network
        this.emit('network', network)
    }

    close() {
        this.closed = true
        clearTimeout(this.routeCheck)
        this.stopCapture()
        clearTimeout(this.pending?.timer)
        this.context.off('page', this.onPage)
        this.context.off('request', this.onRequest)
        this.context.off('response', this.onResponse)
        this.context.off('requestfailed', this.onRequestFailed)
        this.emit('ended')
        this.removeAllListeners()
    }
}
