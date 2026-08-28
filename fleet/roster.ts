import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Who is in the fleet, and which account this process is driving.
 *
 * Role scripts under fleet/ are shared by every account, so none of them may
 * name a bot. They ask here instead: resolveSelf() for the account this
 * process was launched for, listBots() for everyone. Both answers come from
 * scanning bots/ on disk, so an account added tomorrow is picked up without
 * editing any role.
 */
export interface BotIdentity {
    /** Directory name under bots/. Also where this bot's per-bot state lives. */
    dir: string;
    /** In-game character name, from BOT_USERNAME in bots/<dir>/bot.env. */
    username: string;
}

/**
 * Matches how runner.ts, cli.ts, create-bot.ts and fleet/lock.ts all locate a
 * bot: cwd is the repo root.
 */
export function botsRoot(): string {
    return join(process.cwd(), 'bots');
}

/** Per-bot state directory. Locks, supply requests and receipts all live here. */
export function botDirPath(botDir: string): string {
    return join(botsRoot(), botDir);
}

/**
 * Every account with real credentials, sorted by directory name.
 *
 * bots/lib holds shared script code and bots/_template holds a placeholder
 * username, so neither is an account. Both are excluded by the same rule the
 * directory layout already encodes: an account is a non-underscore directory
 * whose bot.env names a concrete BOT_USERNAME.
 */
export function listBots(): BotIdentity[] {
    const root = botsRoot();
    if (!existsSync(root)) return [];

    const bots: BotIdentity[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
        const username = readUsername(join(root, entry.name, 'bot.env'));
        if (username) bots.push({ dir: entry.name, username });
    }
    return bots.sort((a, b) => compare(a.dir, b.dir));
}

/**
 * The account this process is driving.
 *
 * Resolution mirrors sdk/runner.ts's own credential lookup so a role script
 * and the runner can never disagree about who they are: the first positional
 * argument wins, falling back to BOT_USERNAME when the caller used
 * `bun --env-file=bots/<name>/bot.env`.
 *
 * Throws rather than guessing. A role that picked the wrong account would
 * take over a bot mid-grind, which is exactly what fleet/lock.ts exists to
 * prevent, and a lock taken under the wrong name would not prevent it.
 */
export function resolveSelf(): BotIdentity {
    const bots = listBots();
    const known = bots.length ? bots.map(b => b.dir).join(', ') : '(none found under bots/)';

    const arg = process.argv.slice(2).find(a => !a.startsWith('-'));
    if (arg) {
        const match = findBot(bots, arg);
        if (match) return match;
        throw new Error(`No bot "${arg}" under ${botsRoot()}. Known bots: ${known}`);
    }

    const envName = process.env.BOT_USERNAME;
    if (envName) {
        const match = findBot(bots, envName);
        if (match) return match;
        throw new Error(`BOT_USERNAME is "${envName}" but no bots/<dir>/bot.env claims that name. Known bots: ${known}`);
    }

    throw new Error(
        `Cannot tell which bot to run as. Pass one as the first argument ` +
        `(bun ${process.argv[1] ?? 'fleet/<role>.ts'} <botName>). Known bots: ${known}`
    );
}

/**
 * Plain codepoint order. localeCompare collates case-insensitively and can
 * ignore punctuation, which makes fleet ordering depend on the host's locale.
 */
export function compare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

/** The account named by `nameOrDir`, matched on directory then character name. */
export function findBot(bots: BotIdentity[], nameOrDir: string): BotIdentity | null {
    return bots.find(b => b.dir === nameOrDir)
        ?? bots.find(b => b.username.toLowerCase() === nameOrDir.toLowerCase())
        ?? null;
}

/**
 * Reads BOT_USERNAME out of a bot.env without touching process.env. The
 * runner's loadEnvFile() assigns into process.env, which would overwrite the
 * identity this process is trying to establish.
 */
function readUsername(envPath: string): string | null {
    let content: string;
    try {
        content = readFileSync(envPath, 'utf8');
    } catch {
        return null;
    }

    for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('BOT_USERNAME=')) continue;
        const value = trimmed.slice('BOT_USERNAME='.length).trim();
        // bots/_template ships BOT_USERNAME={{USERNAME}} for create-bot.ts.
        return value && !value.includes('{{') ? value : null;
    }
    return null;
}
