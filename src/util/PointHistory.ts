import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { getProjectRoot } from './Load'

let insertPoint: StatementSync | undefined

function pointHistoryFile(): string {
    return path.join(getProjectRoot(), 'config', '.points.sqlite')
}

function openPointHistory(): StatementSync {
    const file = pointHistoryFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.closeSync(fs.openSync(file, 'a', 0o600))

    const db = new DatabaseSync(file)
    try {
        db.exec(`
            PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            CREATE TABLE IF NOT EXISTS point_history_source (id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS point_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT NOT NULL,
                ts TEXT NOT NULL,
                points INTEGER NOT NULL,
                gained INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS point_history_ts ON point_history(ts);
        `)
        db.prepare(
            'INSERT INTO point_history_source (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM point_history_source)'
        ).run(randomUUID())
        return db.prepare('INSERT INTO point_history (email, ts, points, gained) VALUES (?, ?, ?, ?)')
    } catch (error) {
        db.close()
        throw error
    }
}

interface RunPointBalance {
    email: string
    finalPoints: number
    collectedPoints: number
}

export function readRunPointBalances(startTime: number): RunPointBalance[] {
    const file = pointHistoryFile()
    if (!fs.existsSync(file)) return []
    const db = new DatabaseSync(file, { readOnly: true })
    try {
        db.exec('PRAGMA busy_timeout = 5000')
        return db
            .prepare(
                `
            WITH balances AS (
                SELECT email, points, SUM(gained) OVER (PARTITION BY email) AS collected,
                    ROW_NUMBER() OVER (PARTITION BY email ORDER BY id DESC) AS latest
                FROM point_history WHERE ts >= ?
            )
            SELECT email, points AS finalPoints, collected AS collectedPoints FROM balances WHERE latest = 1
        `
            )
            .all(new Date(startTime).toISOString()) as unknown as RunPointBalance[]
    } finally {
        db.close()
    }
}

export class AccountPointHistory {
    initial: number | undefined
    latest: number | undefined
    private persisted: number | undefined
    private writeFailed = false

    constructor(
        private readonly email: string,
        private readonly warn: (error: unknown) => void
    ) {}

    get persistedGain(): number | undefined {
        if (this.persisted === undefined || this.initial === undefined) return undefined
        return this.persisted - this.initial
    }

    record(points: number | null | undefined): void {
        if (typeof points !== 'number' || !Number.isSafeInteger(points) || points < 0) return

        const previous = this.persisted ?? this.initial ?? points
        this.initial ??= points
        this.latest = points
        if (points === this.persisted) return

        try {
            insertPoint ??= openPointHistory()
            insertPoint.run(this.email, new Date().toISOString(), points, points - previous)
            this.persisted = points
            this.writeFailed = false
        } catch (error) {
            if (!this.writeFailed) this.warn(error)
            this.writeFailed = true
        }
    }
}
