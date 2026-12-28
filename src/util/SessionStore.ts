import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { personal, withoutPersonalMailbox } from './OutlookState'

import type { BrowserContext } from 'patchright'
import type { BrowserFingerprintWithHeaders } from 'fingerprint-generator'

export type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>

export interface LoadedSession {
    storageState: StorageState | null
    fingerprint: BrowserFingerprintWithHeaders | null
    updatedAt: number
    expiredCookiesRemoved: number
}

interface SessionRow {
    storage_state: string | null
    fingerprint: string | null
    updated_at: number
}

let db: DatabaseSync | null = null

function platformOf(isMobile: boolean): 'mobile' | 'desktop' {
    return isMobile ? 'mobile' : 'desktop'
}

function removeExpiredCookies(storageState: StorageState): {
    storageState: StorageState
    expiredCookiesRemoved: number
} {
    const now = Date.now() / 1000
    const cookies = storageState.cookies.filter(
        cookie => cookie.expires === -1 || !Number.isFinite(cookie.expires) || cookie.expires > now
    )
    const expiredCookiesRemoved = storageState.cookies.length - cookies.length

    return {
        storageState: expiredCookiesRemoved ? { ...storageState, cookies } : storageState,
        expiredCookiesRemoved
    }
}

function openDb(sessionPath: string, filename: string): DatabaseSync {
    const dir = path.resolve(process.cwd(), sessionPath)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
        fs.chmodSync(dir, 0o700)
    } catch {}

    const dbPath = path.join(dir, filename)
    const database = new DatabaseSync(dbPath)
    try {
        fs.chmodSync(dbPath, 0o600)
    } catch {}

    try {
        database.exec('PRAGMA busy_timeout = 5000')
        database.exec('PRAGMA journal_mode = WAL')
        database.exec('PRAGMA synchronous = NORMAL')
        database.exec(`
            CREATE TABLE IF NOT EXISTS sessions (
                email         TEXT NOT NULL,
                platform      TEXT NOT NULL,
                storage_state TEXT,
                fingerprint   TEXT,
                updated_at    INTEGER NOT NULL,
                PRIMARY KEY (email, platform)
            );
            CREATE TABLE IF NOT EXISTS account_metadata (
                email           TEXT PRIMARY KEY COLLATE NOCASE,
                resolved_region TEXT,
                updated_at      INTEGER NOT NULL
            );
        `)

        return database
    } catch (error) {
        database.close()
        throw error
    }
}

function getDb(sessionPath: string): DatabaseSync {
    return (db ??= openDb(sessionPath, 'sessions.db'))
}

// A failed or cancelled mailbox visit must leave its previous record untouched.
export function loadDesktopOutlook(sessionPath: string, email: string): StorageState | null {
    const file = path.resolve(sessionPath, personal.file)
    if (!fs.existsSync(file)) return null
    const database = new DatabaseSync(file, { readOnly: true })
    try {
        const row = database
            .prepare("SELECT storage_state FROM sessions WHERE email = ? AND platform = 'desktop'")
            .get(email.toLowerCase())
        if (typeof row?.storage_state !== 'string') return null
        const state = JSON.parse(row.storage_state) as StorageState
        return removeExpiredCookies(state).storageState
    } finally {
        database.close()
    }
}

export function saveDesktopOutlook(
    sessionPath: string,
    email: string,
    state: StorageState,
    fingerprint?: BrowserFingerprintWithHeaders
) {
    const { storageState } = removeExpiredCookies(state)
    if (!storageState.cookies.length) throw new Error('未取得有效的邮箱会话')
    const key = email.toLowerCase()
    const serialized = JSON.stringify(storageState)
    const database = openDb(sessionPath, personal.file)
    try {
        database.exec('BEGIN IMMEDIATE')
        const read = database.prepare(
            "SELECT storage_state, updated_at FROM sessions WHERE email = ? AND platform = 'desktop'"
        )
        const previous = database
            .prepare(
                `
            SELECT updated_at, CASE WHEN json_valid(storage_state) THEN json_array_length(storage_state, '$.cookies') END AS count
            FROM sessions WHERE email = ? AND platform = 'desktop'
        `
            )
            .get(key)
        const updatedAt = Date.now()
        database
            .prepare(
                `
            INSERT INTO sessions (email, platform, storage_state, fingerprint, updated_at)
            VALUES (?, 'desktop', ?, ?, ?)
            ON CONFLICT(email, platform) DO UPDATE SET
                storage_state = excluded.storage_state,
                fingerprint = COALESCE(excluded.fingerprint, sessions.fingerprint),
                updated_at = excluded.updated_at
        `
            )
            .run(key, serialized, fingerprint ? JSON.stringify(fingerprint) : null, updatedAt)
        const written = read.get(key)
        if (written?.storage_state !== serialized || written.updated_at !== updatedAt) {
            throw new Error('邮箱会话回读校验失败')
        }
        database.exec('COMMIT')
        return {
            previousCount: previous ? previous.count : 0,
            previousAt: previous?.updated_at,
            updatedAt,
            count: storageState.cookies.length
        }
    } catch (error) {
        if (database.isTransaction) database.exec('ROLLBACK')
        throw error
    } finally {
        database.close()
    }
}

export function loadSession(
    sessionPath: string,
    email: string,
    isMobile: boolean,
    maxAgeMs?: number
): LoadedSession | null {
    const database = getDb(sessionPath)
    const row = database
        .prepare('SELECT storage_state, fingerprint, updated_at FROM sessions WHERE email = ? AND platform = ?')
        .get(email, platformOf(isMobile)) as SessionRow | undefined

    if (!row) return null

    if (maxAgeMs && Date.now() - row.updated_at > maxAgeMs) {
        return null
    }

    const storedState = row.storage_state ? (JSON.parse(row.storage_state) as StorageState) : null
    const sanitized = storedState ? removeExpiredCookies(storedState) : { storageState: null, expiredCookiesRemoved: 0 }

    if (sanitized.expiredCookiesRemoved) {
        database
            .prepare('UPDATE sessions SET storage_state = ? WHERE email = ? AND platform = ?')
            .run(JSON.stringify(sanitized.storageState), email, platformOf(isMobile))
    }

    return {
        storageState: sanitized.storageState,
        fingerprint: row.fingerprint ? (JSON.parse(row.fingerprint) as BrowserFingerprintWithHeaders) : null,
        updatedAt: row.updated_at,
        expiredCookiesRemoved: sanitized.expiredCookiesRemoved
    }
}

export function saveStorageState(
    sessionPath: string,
    email: string,
    isMobile: boolean,
    storageState: StorageState
): { cookies: number; origins: number } {
    // Checkpoints and browser shutdown also run while a paired session is in use.
    const sanitized = removeExpiredCookies(isMobile ? storageState : withoutPersonalMailbox(storageState)).storageState

    getDb(sessionPath)
        .prepare(
            `INSERT INTO sessions (email, platform, storage_state, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(email, platform)
             DO UPDATE SET storage_state = excluded.storage_state, updated_at = excluded.updated_at`
        )
        .run(email, platformOf(isMobile), JSON.stringify(sanitized), Date.now())
    return { cookies: sanitized.cookies.length, origins: sanitized.origins.length }
}

export function saveFingerprint(
    sessionPath: string,
    email: string,
    isMobile: boolean,
    fingerprint: BrowserFingerprintWithHeaders
): void {
    getDb(sessionPath)
        .prepare(
            `INSERT INTO sessions (email, platform, fingerprint, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(email, platform)
             DO UPDATE SET fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`
        )
        .run(email, platformOf(isMobile), JSON.stringify(fingerprint), Date.now())
}

export function loadResolvedRegion(sessionPath: string, email: string): string | undefined {
    const row = getDb(sessionPath)
        .prepare('SELECT resolved_region FROM account_metadata WHERE email = ?')
        .get(email) as { resolved_region?: string | null } | undefined

    return row?.resolved_region ?? undefined
}

export function saveResolvedRegion(sessionPath: string, email: string, region: string): void {
    if (!/^[A-Z]{2}$/.test(region)) {
        throw new Error(`Invalid resolved account region: ${region}`)
    }

    getDb(sessionPath)
        .prepare(
            `INSERT INTO account_metadata (email, resolved_region, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(email)
             DO UPDATE SET resolved_region = excluded.resolved_region, updated_at = excluded.updated_at`
        )
        .run(email, region, Date.now())
}

export function closeSessionStore(): void {
    if (!db) return
    try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        db.close()
    } catch {}
    db = null
}
