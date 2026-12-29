import { randomBytes } from 'crypto'
import type { Page } from 'patchright'
import { URLSearchParams } from 'url'

import { URLs } from '../../../constants/urls'
import type { MicrosoftRewardsBot } from '../../../index'

interface TokenResponse {
    access_token?: string
    error?: string
    error_description?: string
}

export class MobileAccessLogin {
    private clientId = '0000000040170455'
    private authUrl = URLs.auth.oauthAuthorize
    private redirectUrl = URLs.auth.oauthRedirect
    private tokenUrl = URLs.auth.oauthToken
    private scope = 'service::prod.rewardsplatform.microsoft.com::MBI_SSL'

    constructor(
        private bot: MicrosoftRewardsBot,
        private page: Page
    ) {}

    private authorizationUrl(email: string): URL {
        const url = new URL(this.authUrl)
        url.search = new URLSearchParams({
            response_type: 'code',
            client_id: this.clientId,
            redirect_uri: this.redirectUrl,
            scope: this.scope,
            state: randomBytes(16).toString('hex'),
            access_type: 'offline_access',
            login_hint: email
        }).toString()
        return url
    }

    async openInteractive(email: string): Promise<() => boolean> {
        const request = this.authorizationUrl(email)
        await this.page.goto(request.href, { waitUntil: 'domcontentloaded', timeout: 30000 })
        return () => Boolean(this.extractCode(this.page.url(), request))
    }

    async get(email: string): Promise<string> {
        try {
            const authorizeUrl = this.authorizationUrl(email)

            this.bot.logger.debug(
                this.bot.isMobile,
                'LOGIN-APP',
                `认证URL构建完成: ${authorizeUrl.origin}${authorizeUrl.pathname}`
            )

            let code = await this.resolveCodeViaRequest(authorizeUrl)
            if (!code) {
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'LOGIN-APP',
                    '基于请求的OAuth未返回代码，通过当前浏览器上下文重试'
                )
                code = await this.resolveCodeViaBrowser(authorizeUrl)
            }

            if (!code) {
                this.bot.logger.warn(this.bot.isMobile, 'LOGIN-APP', '无法解析移动OAuth代码 - 本次运行将跳过应用活动')
                return ''
            }

            this.bot.logger.debug(this.bot.isMobile, 'LOGIN-APP', '已解析OAuth代码，正在交换访问令牌')

            const data = new URLSearchParams()
            data.append('grant_type', 'authorization_code')
            data.append('client_id', this.clientId)
            data.append('code', code)
            data.append('redirect_uri', this.redirectUrl)
            data.append('scope', this.scope)

            const response = await this.bot.http.request<TokenResponse>({
                url: this.tokenUrl,
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                data: data.toString()
            })

            const token = response?.data?.access_token ?? ''
            if (!token) {
                const error = response?.data?.error ?? 'unknown_error'
                const description = response?.data?.error_description ?? 'No access_token in token response'
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'LOGIN-APP',
                    `移动令牌交换失败 | error=${error} | description=${description}`
                )
                return ''
            }

            this.bot.logger.info(this.bot.isMobile, 'LOGIN-APP', '移动访问令牌已接收')
            return token
        } catch {
            this.bot.logger.error(this.bot.isMobile, 'LOGIN-APP', '移动应用授权请求失败')
            return ''
        }
    }

    private async resolveCodeViaRequest(authorizeUrl: URL): Promise<string> {
        try {
            this.bot.logger.debug(this.bot.isMobile, 'LOGIN-APP', '通过请求解析移动OAuth代码')

            const response = await this.page.request.get(authorizeUrl.href, { maxRedirects: 20, timeout: 30000 })
            const finalUrl = response.url()

            this.bot.logger.debug(
                this.bot.isMobile,
                'LOGIN-APP',
                `OAuth请求解析完成 → ${this.safeUrl(finalUrl)} (状态 ${response.status()})`
            )

            return this.extractCode(finalUrl, authorizeUrl)
        } catch {
            this.bot.logger.debug(this.bot.isMobile, 'LOGIN-APP', 'OAuth 授权请求失败')
            return ''
        }
    }

    private async resolveCodeViaBrowser(authorizeUrl: URL): Promise<string> {
        let oauthPage: Page | null = null

        try {
            oauthPage = await this.page.context().newPage()
            await oauthPage.goto(authorizeUrl.href, { waitUntil: 'domcontentloaded', timeout: 30000 })

            let code = this.extractCode(oauthPage.url(), authorizeUrl)
            if (code) return code

            await oauthPage
                .waitForURL(url => url.pathname.toLowerCase() === '/oauth20_desktop.srf', { timeout: 30000 })
                .catch(() => {})

            code = this.extractCode(oauthPage.url(), authorizeUrl)
            this.bot.logger.debug(
                this.bot.isMobile,
                'LOGIN-APP',
                `OAuth浏览器解析完成 → ${this.safeUrl(oauthPage.url())} | code=${code ? 'present' : 'missing'}`
            )

            return code
        } catch {
            this.bot.logger.debug(this.bot.isMobile, 'LOGIN-APP', 'OAuth 浏览器回退失败')
            return ''
        } finally {
            await oauthPage?.close().catch(() => {})
        }
    }

    private extractCode(rawUrl: string, request: URL): string {
        try {
            const url = new URL(rawUrl)
            const redirect = new URL(this.redirectUrl)
            if (url.origin !== redirect.origin || url.pathname !== redirect.pathname) return ''
            if (url.searchParams.get('state') !== request.searchParams.get('state') || url.searchParams.has('error'))
                return ''
            return url.searchParams.get('code') ?? ''
        } catch {
            return ''
        }
    }

    private safeUrl(rawUrl: string): string {
        try {
            const url = new URL(rawUrl)
            const error = url.searchParams.get('error')
            return `${url.origin}${url.pathname}${error ? `?error=${encodeURIComponent(error)}` : ''}`
        } catch {
            return '(invalid URL)'
        }
    }
}
