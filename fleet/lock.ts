import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

/**
 * Single-owner claim on a bot account, held as bots/{name}/.operator.lock.
 *
 * The gateway does not arbitrate control connections: a second control
 * WebSocket silently preempts the first, and the loser is never told it lost.
 * Two operator scripts pointed at the same account therefore do not collide
 * loudly - they take turns steering the character while both believe they are
 * in charge. Nothing under sdk/ prevents that, so the fleet enforces single
 * ownership out here, before anything calls sdk_connect.
 */
export interface OperatorLock {
    pid: number;
    hostname: string;
    /** ISO 8601. The only liveness signal a lock from another host carries. */
    startedAt: string;
    scriptPath: string;
}

const LOCK_FILE_NAME = '.operator.lock';

// A lock written on another host carries no evidence this one can check:
// process.kill says nothing about a pid on a different machine, and nothing
// refreshes the file after acquire, so age is the only signal there is. The
// threshold is deliberately far longer than any run it might interrupt rather
// than a guess at "probably finished by now" - reclaiming a lock whose owner
// is in fact alive recreates the exact silent-preemption bug this file exists
// to prevent, while refusing one that is in fact dead costs an operator a
// single rm against an error that names the file. Same-host locks never reach
// this rule; their pid settles the question outright.
const REMOTE_LOCK_STALE_AFTER_MS = 12 * 60 * 60 * 1000;

/**
 * What the file on disk currently means. All three entry points read this one
 * verdict rather than each re-deriving "exists, and parses, and is still
 * alive" - they need different subsets of it, and splitting the staleness rule
 * across three call sites is how the subsets drift apart.
 */
type LockFileState =
    | { status: 'absent' }
    | { status: 'unreadable'; reason: string }
    | { status: 'held'; lock: OperatorLock }
    | { status: 'stale'; lock: OperatorLock; reason: string };

/**
 * Claims `botName` for this process, or throws if someone else holds it.
 *
 * `scriptPath` is passed in rather than read from process.argv here so the
 * recorded owner is the operator script a human would go kill, not whatever
 * entry point happens to have imported this module.
 *
 * Release is registered as a synchronous process.on('exit') listener. It has
 * to be synchronous: sdk/runner.ts installs SIGTERM/SIGINT/SIGHUP handlers
 * that call process.exit() directly, and races sdk.disconnect() against a 5s
 * force-exit watchdog that also calls process.exit(). process.exit() abandons
 * pending promises, so an `await unlink(...)` in a caller's own signal handler
 * may simply never run. Node runs every registered 'exit' listener on the way
 * out, so this one fires alongside runner.ts's handlers rather than instead of
 * them, and callers need no coordination with the runner beyond registering
 * early.
 */
export function acquireLock(botName: string, scriptPath: string): void {
    const lockPath = lockPathFor(botName);
    const existing = readLockState(lockPath);

    switch (existing.status) {
        case 'held':
            throw new Error(
                `Bot "${botName}" is already claimed by pid ${existing.lock.pid} on ` +
                `${existing.lock.hostname} (started ${existing.lock.startedAt}, ` +
                `${describeAge(existing.lock.startedAt)} ago, running ${existing.lock.scriptPath}). ` +
                `Two controllers silently preempt each other, so this process will not connect. ` +
                `Stop that process, or delete ${lockPath} if you are certain it is gone.`
            );
        case 'stale':
            console.warn(
                `[lock] Reclaiming stale lock on "${botName}" (pid ${existing.lock.pid} on ` +
                `${existing.lock.hostname}, ${describeAge(existing.lock.startedAt)} old): ${existing.reason}`
            );
            break;
        case 'unreadable':
            console.warn(`[lock] Overwriting unusable lock file ${lockPath}: ${existing.reason}`);
            break;
        case 'absent':
            break;
    }

    const lock: OperatorLock = {
        pid: process.pid,
        hostname: hostname(),
        startedAt: new Date().toISOString(),
        scriptPath,
    };
    const body = JSON.stringify(lock, null, 2) + '\n';

    try {
        // 'wx' is O_CREAT|O_EXCL, so two scripts starting in the same instant
        // cannot both come away believing they won: the loser gets EEXIST here
        // instead of overwriting a claim it never saw.
        writeFileSync(lockPath, body, { flag: 'wx' });
    } catch (err) {
        if (errorCode(err) !== 'EEXIST') throw err;
        if (existing.status === 'absent') {
            throw new Error(
                `Lost a startup race for "${botName}": another process created ${lockPath} ` +
                `just now. Check it with checkLock() and retry if that owner is gone.`
            );
        }
        // The read above already established this file is not a live owner.
        unlinkSync(lockPath);
        writeFileSync(lockPath, body, { flag: 'wx' });
    }

    process.on('exit', () => {
        try {
            releaseLock(botName);
        } catch {
            // An exit listener that throws takes the exit path with it, and
            // there is nothing left to recover to at this point anyway.
        }
    });
}

/**
 * The live owner of `botName`, or null when the bot is free. A stale lock
 * reads as free but is left on disk: only acquireLock reclaims one, so that
 * the reclaim is always attached to a process that logs it and takes over.
 */
export function checkLock(botName: string): OperatorLock | null {
    const state = readLockState(lockPathFor(botName));
    return state.status === 'held' ? state.lock : null;
}

/**
 * Drops this process's claim on `botName`. Deliberately silent when there is
 * nothing to drop, and when the lock on disk belongs to someone else - a
 * release that deleted another process's claim would hand out the account
 * twice, which is the failure this module exists to stop.
 */
export function releaseLock(botName: string): void {
    const lockPath = lockPathFor(botName);
    const state = readLockState(lockPath);
    if (state.status === 'absent' || state.status === 'unreadable') return;
    if (state.lock.pid !== process.pid || state.lock.hostname !== hostname()) return;
    try {
        unlinkSync(lockPath);
    } catch (err) {
        if (errorCode(err) !== 'ENOENT') throw err;
    }
}

function lockPathFor(botName: string): string {
    // Matches how runner.ts, cli.ts and create-bot.ts all locate a bot: cwd is
    // the repo root. A lock resolved anywhere else would guard nothing.
    return join(process.cwd(), 'bots', botName, LOCK_FILE_NAME);
}

function readLockState(lockPath: string): LockFileState {
    let raw: string;
    try {
        raw = readFileSync(lockPath, 'utf8');
    } catch (err) {
        if (errorCode(err) !== 'ENOENT') throw err;
        return { status: 'absent' };
    }

    const lock = parseLock(raw);
    if (!lock) return { status: 'unreadable', reason: 'not a readable lock file' };

    const reason = stalenessReason(lock);
    return reason ? { status: 'stale', lock, reason } : { status: 'held', lock };
}

function parseLock(raw: string): OperatorLock | null {
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        return null;
    }
    if (typeof value !== 'object' || value === null) return null;

    const { pid, hostname: host, startedAt, scriptPath } = value as Partial<OperatorLock>;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
    if (typeof host !== 'string' || typeof startedAt !== 'string' || typeof scriptPath !== 'string') return null;

    return { pid, hostname: host, startedAt, scriptPath };
}

function stalenessReason(lock: OperatorLock): string | null {
    if (lock.hostname === hostname()) {
        return isProcessAlive(lock.pid) ? null : `pid ${lock.pid} is no longer running on this host`;
    }
    const ageMs = Date.now() - Date.parse(lock.startedAt);
    if (Number.isNaN(ageMs) || ageMs < REMOTE_LOCK_STALE_AFTER_MS) return null;
    return `held by ${lock.hostname}, whose processes cannot be checked from here, and older than ` +
        `${REMOTE_LOCK_STALE_AFTER_MS / 3_600_000}h`;
}

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        // ESRCH is a dead pid. EPERM is a live one owned by another user, which
        // is still very much a process that can be driving this bot.
        return errorCode(err) === 'EPERM';
    }
}

function describeAge(startedAt: string): string {
    const ms = Date.now() - Date.parse(startedAt);
    if (Number.isNaN(ms)) return 'unknown age';
    const seconds = Math.round(ms / 1000);
    return seconds < 120 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}

function errorCode(err: unknown): string | undefined {
    return (err as { code?: string } | null)?.code;
}
