// Obscura exposes document.forms as a NodeList, which has no named lookup.
export function repairObscuraLoginForms() {
    const { document, location } = globalThis
    if (location.origin !== 'https://login.live.com' && location.origin !== 'https://login.microsoftonline.com') return

    if (typeof document.forms.namedItem !== 'function') {
        Object.defineProperty(document, 'forms', {
            configurable: true,
            get() {
                return this.getElementsByTagName('form')
            }
        })
    }

    // Legacy Microsoft pages also address their submission form directly by name.
    if (!('fmHF' in document)) {
        Object.defineProperty(document, 'fmHF', {
            configurable: true,
            get() {
                return this.forms.namedItem('fmHF') ?? undefined
            }
        })
    }
}
