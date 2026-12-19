export async function openAccountLogin(account, platform, context) {
    const client = context.api.forServer(account.serverId)
    const label = platform === 'mobile' ? '移动端' : '桌面端'
    const dialog = document.createElement('dialog')
    dialog.className = 'account-login-dialog'
    dialog.innerHTML = `
        <h2></h2>
        <p role="status">正在打开微软登录页…</p>
        <div class="account-login-scroll">
            <div class="account-login-screen" hidden>
                <img alt="微软登录页">
                <input aria-label="微软登录输入框" autocomplete="off" spellcheck="false" maxlength="1024" hidden>
            </div>
        </div>
        <div class="account-login-actions">
            <button type="button" class="btn" data-refresh>刷新画面</button>
            <button type="button" class="btn btn-primary" data-verify>验证登录</button>
            <button type="button" class="btn" data-cancel>取消</button>
        </div>`
    dialog.querySelector('h2').textContent = `${label}登录 · ACCOUNT_${account.index}`
    const status = dialog.querySelector('[role=status]')
    const screen = dialog.querySelector('.account-login-screen')
    const input = screen.querySelector('input')
    const image = dialog.querySelector('img')
    const buttons = [...dialog.querySelectorAll('button')]
    let challenge
    let viewport
    let modified = false
    let displayedField = ''
    let busy = false

    const update = async () => {
        const view = await client.interactLogin(challenge.id, { action: 'view' })
        viewport = view.viewport
        image.src = `data:image/png;base64,${view.image}`
        screen.hidden = false
        const field = view.field
        input.hidden = !field || !viewport
        const fieldKey = input.hidden ? '' : JSON.stringify([view.host, view.path, field.type, field.id])
        if (!fieldKey || fieldKey !== displayedField) input.value = ''
        displayedField = fieldKey
        modified = false
        if (!input.hidden) {
            input.type = field.type === 'password' ? 'password' : 'text'
            input.inputMode = field.type === 'number' ? 'numeric' : field.type === 'tel' ? 'tel' : 'text'
            input.style.left = `${(field.x / viewport.width) * 100}%`
            input.style.top = `${(field.y / viewport.height) * 100}%`
            input.style.width = `${(field.width / viewport.width) * 100}%`
            input.style.height = `${(field.height / viewport.height) * 100}%`
            input.focus({ preventScroll: true })
        }
        status.textContent = input.hidden ? `微软登录页 · ${view.host}` : '可以直接输入，按回车继续'
    }

    const setBusy = value => {
        busy = value
        for (const button of buttons) button.disabled = value
        image.inert = value
        input.readOnly = value
    }

    const interact = async command => {
        if (!challenge || busy) return
        setBusy(true)
        try {
            if (modified && command.action !== 'cancel') {
                await client.interactLogin(challenge.id, { action: 'fill', text: input.value })
                modified = false
            }
            if (command.action === 'view') {
                await update()
                return
            }
            if (command.action === 'verify') status.textContent = '正在验证登录…'
            const result = await client.interactLogin(challenge.id, command)
            if (result.verified || result.cancelled) {
                dialog.close()
                context.invalidate()
                await context.refresh()
                if (result.verified) context.toast(`${label}网页登录已确认`, 'success')
                return
            }
            await update()
        } catch (error) {
            status.textContent = error.message
        } finally {
            setBusy(false)
        }
    }

    const cancel = () => {
        if (busy) return
        if (challenge) void interact({ action: 'cancel' })
        else dialog.close()
    }
    dialog.addEventListener('close', () => dialog.remove(), { once: true })
    dialog.addEventListener('cancel', event => {
        event.preventDefault()
        cancel()
    })
    dialog.querySelector('[data-cancel]').addEventListener('click', cancel)
    dialog.querySelector('[data-refresh]').addEventListener('click', () => void interact({ action: 'view' }))
    dialog.querySelector('[data-verify]').addEventListener('click', () => void interact({ action: 'verify' }))
    input.addEventListener('input', () => {
        modified = true
    })
    input.addEventListener('keydown', event => {
        if (event.isComposing || !['Enter', 'Tab'].includes(event.key)) return
        event.preventDefault()
        const key = event.key === 'Tab' && event.shiftKey ? 'Shift+Tab' : event.key
        void interact({ action: 'key', key })
    })
    image.addEventListener('dragstart', event => event.preventDefault())
    image.addEventListener('click', event => {
        if (!viewport) return
        const rect = image.getBoundingClientRect()
        const x = Math.floor(((event.clientX - rect.left) / rect.width) * viewport.width)
        const y = Math.floor(((event.clientY - rect.top) / rect.height) * viewport.height)
        void interact({ action: 'click', x, y })
    })

    document.body.append(dialog)
    dialog.showModal()
    setBusy(true)
    try {
        await client.prepareLogin({ accountIndex: account.index, platform })
        for (let attempt = 0; attempt < 50; attempt++) {
            const state = await client.loginChallenge()
            if (state.challenge) {
                if (state.challenge.accountIndex !== account.index || state.challenge.platform !== platform) {
                    throw new Error('另一个账号正在登录。')
                }
                challenge = state.challenge
                await update()
                return
            }
            if (!state.preparing) {
                const accountState = (await client.accounts()).accounts?.find(a => a.index === account.index)
                throw new Error(accountState?.login?.reason || '微软登录页未打开，请重试。')
            }
            await new Promise(resolve => setTimeout(resolve, 1000))
        }
        throw new Error('等待微软登录页超时，请稍后重试。')
    } catch (error) {
        status.textContent = error.message
        if (!challenge) {
            const closeButton = dialog.querySelector('[data-cancel]')
            closeButton.textContent = '关闭'
        }
    } finally {
        setBusy(false)
        if (!challenge) {
            for (const button of buttons) button.disabled = !button.hasAttribute('data-cancel')
        }
    }
}
