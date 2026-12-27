import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Bot, Context, GrammyError } from 'grammy';
import type { MessageEntity } from 'grammy/types';
import winston from 'winston';
import { Config, LinksConfig } from './Config.js';
import _logger from './Logger.js';
import { LinkEntity, renderMessageText } from './Links.js';
import StatusMessage from './StatusMessage.js';
import TelegramSource, { enqueueForward } from './TelegramSource.js';
import { ForwardPayload, MediaExtension } from './types.js';

const GROUP_DEBOUNCE_MS = 5000;
const API_PROBE_TIMEOUT_MS = 5000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_API_ROOT = 'https://api.telegram.org';

// Formats Discord renders in an embed; anything else stays a plain (unsupported) document.
const IMAGE_EXTENSION_BY_MIME: Record<string, MediaExtension> = {
    'image/jpeg': 'jpeg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif'
};

interface AlbumBuffer {
    representative: Context;
    items: Context[];
    timeout: ReturnType<typeof setTimeout> | null;
    ready: Promise<void>;
    markReady: () => void;
}

export type MediaClassification =
    | { kind: 'supported'; ext: MediaExtension; fileId: string }
    | { kind: 'unsupported'; media: string } // media: 'sticker', 'voice', 'document(audio/mpeg)', …
    | { kind: 'none' };

export type DownloadResult =
    | { status: 'ok'; file: string }
    | { status: 'unsupported'; kind: string }
    | { status: 'none' }
    | { status: 'failed'; kind: string }; // supported type whose getFile/fetch threw

async function downloadUrl(url: string, dest: string, idleTimeoutMs: number = DOWNLOAD_IDLE_TIMEOUT_MS): Promise<void> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let handle: FileHandle | undefined;

    const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            controller.abort();
            void reader?.cancel().catch(() => undefined);
        }, idleTimeoutMs);
    };

    try {
        arm();

        const response = await fetch(url, { signal: controller.signal });

        if (!response.ok) {
            void response.body?.cancel().catch(() => undefined);
            throw new Error(`file download failed: ${response.status}`);
        }

        handle = await fs.open(dest, 'w');

        if (!response.body) {
            // Fallback for fetch implementations that expose only arrayBuffer().
            await handle.writeFile(Buffer.from(await response.arrayBuffer()));
            return;
        }

        reader = response.body.getReader();

        for (;;) {
            arm();
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            await handle.writeFile(value);
        }

        controller.signal.throwIfAborted();
    } catch (error) {
        if (controller.signal.aborted) {
            throw new Error(`file download stalled for more than ${idleTimeoutMs} ms`, { cause: error });
        }
        throw error;
    } finally {
        clearTimeout(timer);
        await handle?.close().catch(() => undefined);
    }
}

function toLinkEntities(entities: MessageEntity[] | undefined): LinkEntity[] {
    return (entities ?? []).flatMap(entity => {
        if (entity.type === 'text_link') {
            return [{ offset: entity.offset, length: entity.length, url: entity.url }];
        }

        if (entity.type === 'url') {
            return [{ offset: entity.offset, length: entity.length }];
        }

        return [];
    });
}

/** Normalizes a grammY message context into a source-agnostic ForwardPayload. */
function toForwardPayload(ctx: Context, mediaFiles: string[], links?: LinksConfig): ForwardPayload {
    const msg = ctx.msg!;
    const chat = ctx.chat;
    const senderName = [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ');
    const title = chat?.title ?? (senderName || 'Telegram');
    const username = chat?.username;
    const url = username ? `https://t.me/${username}/${msg.message_id}` : 'https://example.org/';
    const text = msg.caption ?? msg.text ?? '';
    const entities = msg.caption !== undefined ? msg.caption_entities : msg.entities;

    return {
        title,
        url,
        text: renderMessageText(text, toLinkEntities(entities), links),
        mediaFiles,
        sourceId: ctx.from?.id ?? ctx.chat?.id
    };
}

/**
 * Bot API ingest source (grammY). Receives content sent/forwarded to the bot (DMs)
 * and posts from channels where the bot is an administrator (`channel_post`), and
 * forwards them to Discord via the shared {@link TelegramSource} pipeline.
 *
 * Only messages from allow-listed chats/users are accepted (deny by default).
 * Media download uses the configured API endpoint — the cloud API caps downloads
 * at 20 MB; a self-hosted Bot API server raises that to 2 GB.
 */
export default class TelegramBotClient extends TelegramSource {
    private readonly bot: Bot;
    private readonly token: string;
    private readonly apiRoot: string;
    private readonly albums = new Map<string, AlbumBuffer>();

    constructor(config: Config, logger: winston.Logger | null = null) {
        super(config, logger || _logger);

        if (!config.bot?.token) {
            throw new Error('bot.token is required when the bot source is enabled');
        }

        this.token = config.bot.token;
        this.apiRoot = config.bot.api_server || DEFAULT_API_ROOT;
        this.bot = new Bot(this.token, { client: { apiRoot: this.apiRoot } });
    }

    async init(): Promise<void> {
        this.bot.on(['message', 'channel_post'], ctx => this.handle(ctx));
        this.bot.catch(err => this.logger.error('Telegram bot error', { error: err }));

        this.logger.info(`Telegram bot API endpoint: ${this.apiRoot}`);
        await this.warnIfApiUnreachable();
        await this.bot.init();
        this.logger.info(`Running Telegram bot @${this.bot.botInfo.username}`);

        // start() long-polls until stopped; run it in the background so init() returns.
        // grammY retries transient errors itself and only rejects for 401/409 (fatal).
        void this.bot.start().catch(error => this.handlePollingFailure(error));
    }

    /** Fatal long-polling failure is not recoverable in-process: log the cause and exit non-zero. */
    private handlePollingFailure(error: unknown): never {
        const code = error instanceof GrammyError ? error.error_code : undefined;

        if (code === 401) {
            this.logger.error('Telegram rejected the bot token (401 Unauthorized) — polling stopped; check bot.token', {
                error
            });
        } else if (code === 409) {
            this.logger.error(
                'Another poller is using this bot token (409 Conflict) — polling stopped; stop the second instance or remove the webhook',
                { error }
            );
        } else {
            this.logger.error('Telegram bot polling stopped fatally', { error });
        }

        process.exit(1);
    }

    /**
     * An unreachable api_server otherwise fails silently: grammY retries the connection
     * forever, so the process looks healthy while receiving nothing at all. Probe once at
     * startup and say so loudly. Any HTTP response counts as reachable (a live Bot API
     * server 404s on its root path); only a connection failure is worth reporting.
     */
    private async warnIfApiUnreachable(): Promise<void> {
        try {
            await fetch(this.apiRoot, { signal: AbortSignal.timeout(API_PROBE_TIMEOUT_MS) });
        } catch (error) {
            this.logger.error(
                `Bot API unreachable at ${this.apiRoot} — the bot will receive no updates. ` +
                    'Check that the telegram-bot-api server is running ' +
                    '(.local/telegram-bot-api.compose.yml for local dev), or set bot.api_server to "" ' +
                    'to use the Telegram cloud API.',
                { error }
            );
        }
    }

    /** Deny by default: accept allow-listed channels (chat id) or allow-listed users in private chats. */
    private isAllowed(ctx: Context): boolean {
        const allowedChats = this.config.bot?.allowed_chat_ids ?? [];
        const allowedUsers = this.config.bot?.allowed_user_ids ?? [];

        if (ctx.chat && allowedChats.includes(ctx.chat.id)) {
            return true;
        }

        // User allow-list is for DM submissions only; group posts must match allowed_chat_ids.
        return ctx.chat?.type === 'private' && ctx.from !== undefined && allowedUsers.includes(ctx.from.id);
    }

    private async handle(ctx: Context): Promise<void> {
        if (ctx.msg === undefined || !this.isAllowed(ctx)) {
            if (ctx.from) {
                this.logger.info(
                    `Ignored non-allowlisted sender: id=${ctx.from.id} @${ctx.from.username ?? '?'} chat=${ctx.chat?.id}`
                );
            }
            return;
        }

        const groupId = ctx.msg.media_group_id;

        if (groupId !== undefined) {
            this.bufferAlbumItem(groupId, ctx);
            return;
        }

        void enqueueForward(() => this.handleSingle(ctx)).catch(error => {
            this.logger.error('Failed to process Telegram message', { error });
        });
    }

    private async handleSingle(ctx: Context): Promise<void> {
        const msg = ctx.msg!;
        const text = msg.caption ?? msg.text ?? '';
        const classification = this.classifyMedia(msg);
        const isDm = ctx.chat?.type === 'private';

        // Nothing forwardable: reject (DM) and never dispatch — no empty Discord messages.
        if (classification.kind !== 'supported' && !text) {
            if (isDm) {
                const media = classification.kind === 'unsupported' ? ` (${classification.media})` : '';
                await this.reply(ctx, `⚠️ Unsupported content${media} — nothing to forward`);
            }
            return;
        }

        const status = isDm
            ? await this.createDmStatus(
                  ctx,
                  classification.kind === 'supported' ? '⬇️ Downloading from Telegram…' : '📤 Forwarding to Discord…'
              )
            : null;

        let file: string | null = null;
        let skippedNote = classification.kind === 'unsupported' ? `skipped: ${classification.media}` : null;

        if (classification.kind === 'supported') {
            const result = await this.downloadMedia(ctx);

            if (result.status === 'ok') {
                file = result.file;
            } else {
                if (!text) {
                    await status?.finish(`❌ Failed to fetch the ${classification.ext === 'mp4' ? 'video' : 'photo'}`);
                    return;
                }
                skippedNote = 'media download failed';
            }
        }

        const payload = toForwardPayload(ctx, file ? [file] : [], this.config.links);
        status?.attach(payload);

        await this.dispatch(payload);

        await status?.finish(`✅ Delivered${skippedNote ? ` (text only; ${skippedNote})` : ''}`);
    }

    /** Creates the DM progress message and wires stage updates/failures onto a payload. */
    private async createDmStatus(
        ctx: Context,
        initialText: string
    ): Promise<{
        attach: (payload: ForwardPayload) => void;
        finish: (finalText: string) => Promise<void>;
    }> {
        const status = await StatusMessage.create(ctx.api, ctx.chat!.id, initialText, this.logger, ctx.msg?.message_id);
        const failures: string[] = [];

        return {
            attach: payload => {
                if (!status) {
                    return;
                }

                payload.onStatus = s => {
                    if (s.stage === 'converting') {
                        status.update('🎞️ Converting video…');
                    } else if (s.stage === 'uploading') {
                        status.update(`📤 Sending to Discord (${s.chunk}/${s.totalChunks})…`);
                    } else {
                        failures.push(s.reason);
                    }
                };
            },
            finish: async finalText => {
                await status?.finalize(failures.length > 0 ? `❌ Failed: ${failures[0]}` : finalText);
            }
        };
    }

    /**
     * DM reply anchored to the submitted message (so it is clear which submission it
     * refers to); never breaks the pipeline on Telegram errors.
     */
    private async reply(ctx: Context, text: string): Promise<void> {
        try {
            const messageId = ctx.msg?.message_id;

            await (messageId === undefined
                ? ctx.reply(text)
                : ctx.reply(text, { reply_parameters: { message_id: messageId } }));
        } catch (error) {
            this.logger.error('Failed to send status reply', { error });
        }
    }

    /**
     * Accumulates album items sharing a media_group_id, flushing 5 s after the last
     * one *arrives*. Downloads happen at flush time, so a slow download cannot split
     * the album or block the next update.
     */
    private bufferAlbumItem(groupId: string, ctx: Context): void {
        let album = this.albums.get(groupId);

        if (album === undefined) {
            let markReady!: () => void;
            const ready = new Promise<void>(resolve => {
                markReady = resolve;
            });
            album = { representative: ctx, items: [], timeout: null, ready, markReady };

            this.albums.set(groupId, album);

            const target = album;
            void enqueueForward(() => this.flushAlbum(groupId, target)).catch(error => {
                this.logger.error(`Failed to process album ${groupId}`, { error });
            });
        }

        // Prefer the caption-bearing message as the representative (its text/url wins).
        const caption = ctx.msg?.caption ?? ctx.msg?.text;
        const repCaption = album.representative.msg?.caption ?? album.representative.msg?.text;
        if (caption && !repCaption) {
            album.representative = ctx;
        }

        album.items.push(ctx);

        const current = album;
        if (current.timeout) {
            clearTimeout(current.timeout);
        }
        current.timeout = setTimeout(() => {
            current.timeout = null;
            if (this.albums.get(groupId) === current) {
                this.albums.delete(groupId);
            }
            current.markReady();
        }, GROUP_DEBOUNCE_MS);
    }

    private async flushAlbum(groupId: string, album: AlbumBuffer): Promise<void> {
        await album.ready;

        const rep = album.representative;
        const text = rep.msg?.caption ?? rep.msg?.text ?? '';
        const isDm = rep.chat?.type === 'private';

        try {
            // Downloads run here, one at a time, after grouping is settled.
            const results: DownloadResult[] = [];
            for (const item of album.items) {
                results.push(await this.downloadMedia(item));
            }

            const mediaFiles = results.flatMap(result => (result.status === 'ok' ? [result.file] : []));
            const accepted = mediaFiles.length;
            const skippedKinds = [
                ...new Set(
                    results.flatMap(result =>
                        result.status === 'unsupported' || result.status === 'failed' ? [result.kind] : []
                    )
                )
            ];

            if (accepted === 0 && !text) {
                if (isDm) {
                    const kinds = skippedKinds.length > 0 ? ` (${skippedKinds.join(', ')})` : '';
                    await this.reply(rep, `⚠️ Unsupported content${kinds} — nothing to forward`);
                }
                return;
            }

            const status = isDm ? await this.createDmStatus(rep, `📤 Processing album (${accepted} items)…`) : null;

            const payload = toForwardPayload(rep, mediaFiles, this.config.links);
            status?.attach(payload);

            await this.dispatch(payload);

            const skipped = skippedKinds.length > 0 ? `; skipped: ${skippedKinds.join(', ')}` : '';
            await status?.finish(`✅ Delivered ${accepted} of ${results.length} items${skipped}`);
        } catch (error) {
            this.logger.error(`Failed to process album ${groupId}`, { error });
        }
    }

    /** Pure classification of a message's media — no I/O, cheap to call repeatedly. */
    private classifyMedia(msg: NonNullable<Context['msg']>): MediaClassification {
        if (msg.photo && msg.photo.length > 0) {
            return { kind: 'supported', ext: 'jpeg', fileId: msg.photo[msg.photo.length - 1].file_id };
        }
        if (msg.video) {
            return { kind: 'supported', ext: 'mp4', fileId: msg.video.file_id };
        }
        if (msg.animation) {
            // GIFs arrive as soundless mp4.
            return { kind: 'supported', ext: 'mp4', fileId: msg.animation.file_id };
        }
        if (msg.document) {
            const mime = msg.document.mime_type ?? '';
            if (mime.startsWith('video/')) {
                return { kind: 'supported', ext: 'mp4', fileId: msg.document.file_id };
            }
            if (IMAGE_EXTENSION_BY_MIME[mime]) {
                return { kind: 'supported', ext: IMAGE_EXTENSION_BY_MIME[mime], fileId: msg.document.file_id };
            }
            return { kind: 'unsupported', media: `document(${mime || 'unknown'})` };
        }

        const kind = (['sticker', 'audio', 'voice', 'video_note'] as const).find(k => msg[k] !== undefined);
        return kind ? { kind: 'unsupported', media: kind } : { kind: 'none' };
    }

    private async downloadMedia(ctx: Context): Promise<DownloadResult> {
        const msg = ctx.msg!;
        const classification = this.classifyMedia(msg);

        if (classification.kind === 'unsupported') {
            this.logger.info(`Skipping unsupported media: ${classification.media}`);
            return { status: 'unsupported', kind: classification.media };
        }
        if (classification.kind === 'none') {
            return { status: 'none' };
        }

        const { ext, fileId } = classification;
        const mediaName = ext === 'mp4' ? 'video' : 'photo';
        const dest = this.newMediaFilePath(ext);

        try {
            const file = await ctx.api.getFile(fileId);

            if (!file.file_path) {
                this.logger.error('Bot media has no file_path (file too large for the cloud API?)');
                return { status: 'failed', kind: mediaName };
            }

            await this.fetchFileTo(file.file_path, dest);

            return { status: 'ok', file: dest };
        } catch (error) {
            await fs.rm(dest, { force: true }).catch(() => undefined);
            const reason = error instanceof Error ? error.message : String(error);
            this.logger.error(`Failed to download bot media (${ext}): ${reason}`);
            return { status: 'failed', kind: mediaName };
        }
    }

    private async fetchFileTo(filePath: string, dest: string): Promise<void> {
        // A --local Bot API server returns an absolute in-container path (its data dir).
        if (path.isAbsolute(filePath)) {
            const serverDir = this.config.bot?.api_server_dir;
            const filesUrl = this.config.bot?.api_files_url;

            // Served over HTTP by a sidecar (nginx): strip the data-dir prefix and fetch.
            if (serverDir && filesUrl) {
                const rel = path.relative(serverDir, filePath);
                await downloadUrl(`${filesUrl.replace(/\/+$/, '')}/${rel}`, dest);
                return;
            }

            // Otherwise the app shares the server's filesystem (e.g. both in Docker).
            await fs.copyFile(filePath, dest);
            return;
        }

        // Cloud or non-local server: download from the standard /file path.
        await downloadUrl(`${this.apiRoot}/file/bot${this.token}/${filePath}`, dest);
    }
}
