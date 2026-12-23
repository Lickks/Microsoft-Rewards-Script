/* global document, getComputedStyle, location, window */

export function repairObscuraLoginAnimation() {
    if (location.hostname !== 'login.live.com' && location.hostname !== 'login.microsoftonline.com') return

    const completedRoutes = new WeakSet()
    const routeSelector = '[data-testid="routeAnimationFluent"]'
    let routeFrame = null
    let routeDeadline = 0

    function finishRouteAnimation(route) {
        // Fluent waits for animationend before replacing the hidden form.
        completedRoutes.add(route)
        route.dispatchEvent(new Event('animationend', { bubbles: true }))
    }

    function completeMissingRouteAnimation(now) {
        routeFrame = null
        const route = document.querySelector(routeSelector)
        if (!route) return

        const style = getComputedStyle(route)
        const opacity = Number.parseFloat(style.opacity)
        if (opacity === 1) completedRoutes.delete(route)
        if ((style.animationName && style.animationName !== 'none') || completedRoutes.has(route)) return

        if (opacity !== 0 && now < routeDeadline) {
            routeFrame = window.requestAnimationFrame(completeMissingRouteAnimation)
            return
        }
        if (!(opacity < 1)) return

        finishRouteAnimation(route)
    }

    function watchRouteAnimation() {
        if (routeFrame !== null) return
        routeFrame = window.requestAnimationFrame(now => {
            routeDeadline = now + 500
            completeMissingRouteAnimation(now)
        })
    }

    const routeObserver = new window.MutationObserver(mutations => {
        if (mutations.some(mutation => mutation.type === 'childList' || mutation.target.matches(routeSelector))) {
            watchRouteAnimation()
        }
    })
    routeObserver.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] })

    // The compositor can hide the form after the frame checks above have stopped.
    window.setInterval(() => {
        const route = document.querySelector(routeSelector)
        if (!route) return
        const style = getComputedStyle(route)
        if (style.opacity === '1') completedRoutes.delete(route)
        if (style.opacity !== '0' || (style.animationName && style.animationName !== 'none')) return
        if (!completedRoutes.has(route)) finishRouteAnimation(route)
    }, 250)
}

// Obscura reports inherited theme variables but can drop declarations that use var().
export function repairObscuraLoginStyles() {
    if (location.hostname !== 'login.live.com' && location.hostname !== 'login.microsoftonline.com') return

    const properties =
        /^(color|background-color|font-family|font-size|font-weight|line-height|border(?:-(?:top|right|bottom|left))?-color|border-radius|min-height|padding-(?:top|right|bottom|left)|(?:row-|column-)?gap)$/
    const variable = /var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g
    const visited = new WeakSet()
    const fitted = new WeakSet()

    function applyFormLayout(provider) {
        if (!window.matchMedia('(max-width: 519px)').matches) return
        const title = provider.querySelector('h1')
        if (title && !fitted.has(title)) {
            const alignment = getComputedStyle(title).getPropertyValue('--titleTextAlign').trim()
            if (alignment) title.style.textAlign = alignment
            fitted.add(title)
        }
        const controls = provider.querySelectorAll(
            '[data-testid="primaryButton"], [data-testid="alternativeActions"] button.fui-Button'
        )
        for (const control of controls) {
            if (fitted.has(control) || !control.parentElement) continue
            const group = control.parentElement
            const layout = getComputedStyle(group)
            if (
                layout.getPropertyValue('--buttonContainerFlexDirection').trim() !== 'column' ||
                layout.getPropertyValue('--buttonContainerAlignItems').trim() !== 'stretch'
            ) {
                continue
            }
            group.style.flexDirection = 'column'
            group.style.alignItems = 'stretch'
            control.style.width = '100%'
            fitted.add(control)
        }
    }

    function refreshStyles() {
        const provider = document.querySelector('.fui-FluentProvider')
        if (!provider) return
        const theme = getComputedStyle(provider)

        function visit(rules) {
            for (const rule of rules) {
                if (rule.cssRules) {
                    visit(rule.cssRules)
                    continue
                }
                if (!rule.style || visited.has(rule)) continue
                visited.add(rule)
                const style = rule.style
                for (const property of Array.from(style)) {
                    if (!properties.test(property)) continue
                    const original = style.getPropertyValue(property)
                    if (!original.includes('var(')) continue
                    let value = original
                    for (let depth = 0; depth < 12 && value.includes('var('); depth++) {
                        const resolved = value.replace(
                            variable,
                            (reference, name, fallback) => theme.getPropertyValue(name).trim() || fallback || reference
                        )
                        if (resolved === value) break
                        value = resolved
                    }
                    if (!value.includes('var(')) {
                        style.setProperty(property, value, style.getPropertyPriority(property))
                    }
                }
            }
        }

        for (const sheet of document.styleSheets) {
            try {
                visit(sheet.cssRules)
            } catch {
                // The browser can prevent a document from reading cross-origin stylesheets.
            }
        }
        applyFormLayout(provider)
    }

    const timer = setInterval(refreshStyles, 500)
    window.addEventListener('pagehide', () => clearInterval(timer), { once: true })
    document.addEventListener('DOMContentLoaded', refreshStyles, { once: true })
}
