import fs from 'node:fs/promises';
import { load as loadYaml } from 'js-yaml';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const workspaceRoot = path.resolve(__dirname, '../../..');

export async function loadConfig(configFile = workspaceRoot + '/config.yml'): Promise<Config> {
    return validateConfig(loadYaml(await fs.readFile(configFile, 'utf8')));
}

function invalid(message: string): never {
    throw new Error(`Invalid config: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNumberArray(value: unknown): value is number[] {
    return Array.isArray(value) && value.every(item => typeof item === 'number' && Number.isInteger(item));
}

function validateConfig(raw: unknown): Config {
    if (!isRecord(raw)) {
        invalid('expected a YAML mapping');
    }

    const requireNonEmptyString = (value: unknown, key: string): string => {
        if (typeof value !== 'string' || value.trim() === '') {
            invalid(`"${key}" must be a non-empty string`);
        }

        return value;
    };

    requireNonEmptyString(raw.dataDir, 'dataDir');
    requireNonEmptyString(raw.logLevel, 'logLevel');
    requireNonEmptyString(raw.discord_bot_token, 'discord_bot_token');

    if (!Array.isArray(raw.discord_channel) || raw.discord_channel.length === 0) {
        invalid('"discord_channel" must be a non-empty list of channel ids');
    }

    const discordChannel = raw.discord_channel.map(value => {
        if (typeof value !== 'string' || value.trim() === '') {
            invalid('"discord_channel" entries must be non-empty strings (quote numeric ids)');
        }

        return value;
    });

    if (
        raw.media_retention_hours !== undefined &&
        (typeof raw.media_retention_hours !== 'number' ||
            !Number.isInteger(raw.media_retention_hours) ||
            raw.media_retention_hours <= 0)
    ) {
        invalid('"media_retention_hours" must be a positive integer');
    }

    const userClient = raw.user_client;

    if (userClient !== undefined && !isRecord(userClient)) {
        invalid('"user_client" must be a mapping');
    }

    if (userClient?.enabled !== undefined && typeof userClient.enabled !== 'boolean') {
        invalid('"user_client.enabled" must be a boolean');
    }

    if (userClient?.enabled !== false) {
        if (typeof raw.api_id !== 'number' || !Number.isInteger(raw.api_id) || raw.api_id <= 0) {
            invalid('"api_id" must be a positive integer');
        }

        requireNonEmptyString(raw.api_hash, 'api_hash');

        if (typeof raw.session_name !== 'string') {
            invalid('"session_name" must be a string');
        }

        if (!isNumberArray(raw.input_channel_ids)) {
            invalid('"input_channel_ids" must be a list of numbers');
        }
    }

    const bot = raw.bot;

    if (bot !== undefined) {
        if (!isRecord(bot)) {
            invalid('"bot" must be a mapping');
        }

        if (bot.enabled !== undefined && typeof bot.enabled !== 'boolean') {
            invalid('"bot.enabled" must be a boolean');
        }

        for (const key of ['token', 'api_server', 'api_server_dir', 'api_files_url'] as const) {
            if (bot[key] !== undefined && typeof bot[key] !== 'string') {
                invalid(`"bot.${key}" must be a string`);
            }
        }

        for (const key of ['allowed_user_ids', 'allowed_chat_ids'] as const) {
            if (bot[key] !== undefined && !isNumberArray(bot[key])) {
                invalid(`"bot.${key}" must be a list of numbers`);
            }
        }
    }

    if (raw.overrides !== undefined) {
        if (!isRecord(raw.overrides)) {
            invalid('"overrides" must be a mapping');
        }

        for (const [id, value] of Object.entries(raw.overrides)) {
            if (!isRecord(value)) {
                invalid(`"overrides.${id}" must be a mapping`);
            }

            for (const key of ['name', 'url'] as const) {
                if (value[key] !== undefined && typeof value[key] !== 'string') {
                    invalid(`"overrides.${id}.${key}" must be a string`);
                }
            }
        }
    }

    if (raw.links !== undefined) {
        if (!isRecord(raw.links)) {
            invalid('"links" must be a mapping');
        }

        if (raw.links.enabled !== undefined && typeof raw.links.enabled !== 'boolean') {
            invalid('"links.enabled" must be a boolean');
        }

        for (const key of ['allowed_domains', 'blocked_domains'] as const) {
            const value = raw.links[key];

            if (
                value !== undefined &&
                (!Array.isArray(value) || value.some(domain => typeof domain !== 'string' || domain.trim() === ''))
            ) {
                invalid(`"links.${key}" must be a list of non-empty strings`);
            }
        }
    }

    return { ...raw, discord_channel: discordChannel } as unknown as Config;
}

export interface Config {
    dataDir: string;
    logLevel: string;
    /** Hours to keep undelivered/partial media in data/ before cleanup (default 24). */
    media_retention_hours?: number;
    api_id: number;
    api_hash: string;
    discord_bot_token: string;
    session_name: string;
    input_channel_ids: number[];
    discord_channel: string[];
    /** Gates the gramjs user-account source (defaults to enabled). */
    user_client?: { enabled?: boolean };
    /** Enables and configures the grammY Bot API source. */
    bot?: BotConfig;
    /**
     * Per-source attribution overrides for the Discord embed, keyed by Telegram
     * user/chat id. `name` replaces the embed title (empty/unset → no title);
     * `url` replaces the link (unset → the name renders as plain text).
     */
    overrides?: Record<string, EmbedOverride>;
    /** Opt-in link handling in forwarded message text. Disabled by default. */
    links?: LinksConfig;
}

export interface LinksConfig {
    enabled?: boolean;
    /** Empty/unset = keep all domains; otherwise only these domains and subdomains. */
    allowed_domains?: string[];
    /** Always dropped; wins over allowed_domains. Matches subdomains too. */
    blocked_domains?: string[];
}

export interface EmbedOverride {
    name?: string;
    url?: string;
}

export interface BotConfig {
    enabled?: boolean;
    /** Bot token from @BotFather. */
    token: string;
    /** Bot API endpoint. Empty = Telegram cloud (20 MB media); a URL = self-hosted server (up to 2 GB). */
    api_server?: string;
    /**
     * For a `--local` self-hosted server: getFile returns an absolute path inside the
     * server's data dir. api_server_dir is that dir (the server's `--dir`); api_files_url
     * is an HTTP base (e.g. an nginx sidecar) serving it. The app strips the dir prefix
     * and fetches `${api_files_url}/<relative>`. Leave both unset for the cloud / a
     * non-local server (standard /file HTTP download), or set only api_server_dir to read
     * the path directly when the app shares the server's filesystem.
     */
    api_server_dir?: string;
    api_files_url?: string;
    /** User IDs permitted to submit via DM (deny by default). */
    allowed_user_ids?: number[];
    /** Chat IDs of channels the bot reads as admin (deny by default). */
    allowed_chat_ids?: number[];
}
