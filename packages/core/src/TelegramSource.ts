import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import winston from 'winston';
import { Config } from './Config.js';
import { ForwardPayload, MediaExtension } from './types.js';

const FILENAME_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

let forwardTail: Promise<void> = Promise.resolve();
const activeFiles = new Set<string>();

/** Marks a file owned by the current forward job so the stale-media sweeper leaves it alone. */
export function trackActiveFile(file: string): void {
    activeFiles.add(file);
}

/** True while the file belongs to the running forward job. */
export function isActiveFileTracked(file: string): boolean {
    return activeFiles.has(file);
}

/**
 * Runs forwarding jobs one at a time in arrival order, shared by all sources.
 * Handlers enqueue and return, so Telegram ingestion never waits on ffmpeg or Discord.
 */
export function enqueueForward(task: () => Promise<void>): Promise<void> {
    const run = forwardTail.then(async () => {
        try {
            await task();
        } finally {
            // Jobs are serialized, so the set only ever holds the running job's files.
            activeFiles.clear();
        }
    });
    forwardTail = run.catch(() => undefined);
    return run;
}

/** Resolves when every currently enqueued forwarding job has finished. */
export function forwardQueueIdle(): Promise<void> {
    return forwardTail;
}

/** Random filename (35 chars from [1..35] of FILENAME_CHARS, matching the legacy generator). */
function randomName(length = 35): string {
    let res = '';

    for (let i = 0; i < length; i++) {
        res += FILENAME_CHARS[Math.ceil(Math.random() * 35)];
    }

    return res;
}

/**
 * Base for Telegram ingest sources (gramjs user account, grammY bot, …). A source
 * collects media + metadata, normalizes it into a {@link ForwardPayload}, and emits
 * a `newMessage` event. The base handles listener dispatch, post-dispatch media
 * cleanup, and writing downloaded media to disk — the parts every source shares.
 */
export default abstract class TelegramSource extends EventEmitter {
    protected readonly config: Config;
    protected readonly logger: winston.Logger;

    constructor(config: Config, logger: winston.Logger) {
        super();

        this.config = config;
        this.logger = logger;
    }

    /** Connect/authenticate and start receiving messages. */
    abstract init(): Promise<unknown>;

    /**
     * Emits the payload to all `newMessage` listeners and waits for them to finish.
     * Downloaded media is removed only when every listener delivered the payload,
     * so a failed forward can still be re-sent instead of being lost.
     */
    protected async dispatch(payload: ForwardPayload): Promise<void> {
        const hasText = typeof payload.text === 'string' && payload.text.trim() !== '';

        if (!hasText && payload.mediaFiles.length === 0) {
            this.logger.debug('Skipping empty payload', { url: payload.url });
            return;
        }

        const listeners = this.listeners('newMessage') as ((payload: ForwardPayload) => unknown)[];
        const results = await Promise.allSettled(listeners.map(listener => listener(payload)));

        if (results.some(result => result.status === 'rejected')) {
            return;
        }

        await this.removeMediaFiles(payload.mediaFiles);
    }

    protected async removeMediaFiles(mediaFiles: ForwardPayload['mediaFiles']): Promise<void> {
        for (const mediaFile of mediaFiles) {
            if (typeof mediaFile !== 'string') {
                continue;
            }

            try {
                await fs.rm(mediaFile, { force: true });
            } catch (error) {
                this.logger.error(`Failed to remove media file ${mediaFile}`, { error });
            }
        }
    }

    /** Path for a new downloaded file in `dataDir/telegram_media` with a random name. */
    protected newMediaFilePath(ext: MediaExtension): string {
        const file = `${this.config.dataDir}/telegram_media/${randomName()}.${ext}`;
        trackActiveFile(file);
        return file;
    }
}
