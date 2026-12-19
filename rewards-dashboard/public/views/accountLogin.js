export async function openAccountLogin(account, platform, context) {
    const client = context.api.forServer(account.serverId)
    const label = platform === 'mobile' ? '移动端' : '桌面端'
    const dialog = document.createElement('dialog')
    dialog.className = 'account-login-dialog'
    dialog.innerHTML = `
        <h2></h2>
        <p role="status">正在打开微软登录页…</p>
        <img alt="微软登录页" hidden>
        <form hidden>
            <label>输入到微软页面 <input type="password" autocomplete="off" spellcheck="false" maxlength="1024"></label>
            <button type="submit" class="btn">输入</button>
            <button type="button" class="btn" data-key="Tab">Tab</button>
            <button type="button" class="btn" data-key="Backspace">退格</button>
            <button type="button" class="btn" data-key="Enter">回车</button>
        </form>
        <div class="account-login-actions">
            <button type="button" class="btn" data-refresh>刷新画面</button>
            <button type="button" class="btn btn-primary" data-verify>验证登录</button>
            <button type="button" class="btn" data-cancel>取消</button>
        </div>`
    dialog.querySelector('h2').textContent = `${label}登录 · ACCOUNT_${account.index}`
    const status = dialog.querySelector('[role=status]')
    const form = dialog.querySelector('form')
    const input = form.querySelector('input')
    const image = dialog.querySelector('img')
    const buttons = [...dialog.querySelectorAll('button')]
    let challenge
    let viewport
    let busy = false

    const update = async () => {
        const view = await client.interactLogin(challenge.id, { action: 'view' })
        viewport = view.viewport
        image.src = `data:image/png;base64,${view.image}`
        image.hidden = false
        form.hidden = false
        status.textContent = `微软登录页 · ${view.host}`
    }

    const setBusy = value => {
        busy = value
        for (const button of buttons) button.disabled = value
        image.inert = value
    }

    const interact = async command => {
        if (!challenge || busy) return
        setBusy(true)
        try {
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
    for (const button of form.querySelectorAll('[data-key]')) {
        button.addEventListener('click', () => void interact({ action: 'key', key: button.dataset.key }))
    }
    form.addEventListener('submit', event => {
        event.preventDefault()
        const text = input.value
        input.value = ''
        if (text) void interact({ action: 'text', text })
    })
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
