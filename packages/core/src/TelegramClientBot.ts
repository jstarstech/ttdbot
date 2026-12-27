import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import prompts from 'prompts';
import { Api, TelegramClient } from 'telegram';
import { DownloadMediaInterface } from 'telegram/client/downloads.js';
import { NewMessage, NewMessageEvent } from 'telegram/events/index.js';
import { LogLevel, Logger } from 'telegram/extensions/Logger.js';
import { StringSession } from 'telegram/sessions/index.js';
import winston from 'winston';
import { Config, LinksConfig } from './Config.js';
import _logger from './Logger.js';
import { LinkEntity, renderMessageText } from './Links.js';
import TelegramSource, { enqueueForward } from './TelegramSource.js';
import { eventsGrouped, eventsGroupedResult, ForwardPayload, MediaExtension } from './types.js';

/** Backpressure-aware sink for gramjs downloads: writes each chunk straight to the file handle. */
class FileSink {
    private closed: Promise<void> | undefined;
    bytesWritten = 0;

    constructor(private readonly handle: FileHandle) {}

    async write(chunk: Uint8Array): Promise<void> {
        await this.handle.writeFile(chunk);
        this.bytesWritten += chunk.length;
    }

    close(): Promise<void> {
        this.closed ??= this.handle.close().catch(() => {});
        return this.closed;
    }
}

/** Interactive login needs a terminal; inside Docker stdin is not a TTY and prompts would hang. */
function assertInteractiveTty(): void {
    if (!process.stdin.isTTY) {
        throw new Error(
            'Telegram session is not authorized and stdin is not a TTY — run the login locally once and put the StringSession into config.yml "session_name"'
        );
    }
}

function createGroupedBatch(): eventsGrouped {
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => {
        markReady = resolve;
    });

    return { events: [], mediaFiles: [], timeout: null, ready, markReady, queued: false };
}

class CustomLogger extends Logger {
    private readonly logger: winston.Logger;

    constructor(logger: winston.Logger) {
        super();
        this.logger = logger;
    }

    override log(level: LogLevel, message: string) {
        this.logger.log(level, message);
    }
}

function toLinkEntities(entities: Api.TypeMessageEntity[] | undefined): LinkEntity[] {
    return (entities ?? []).flatMap(entity => {
        const raw = entity as { className?: string; offset: number; length: number; url?: string };

        if (raw.className === 'MessageEntityTextUrl' && raw.url !== undefined) {
            return [{ offset: raw.offset, length: raw.length, url: raw.url }];
        }

        if (raw.className === 'MessageEntityUrl') {
            return [{ offset: raw.offset, length: raw.length }];
        }

        return [];
    });
}

/**
 * Normalizes grouped gramjs events into a source-agnostic ForwardPayload
 * (channel title, t.me url, caption text, downloaded media).
 */
async function buildForwardPayload(
    eventsGroupedResult: eventsGroupedResult,
    links?: LinksConfig
): Promise<ForwardPayload> {
    const first = eventsGroupedResult.events[0];
    const sender = (await first.message.getSender()) as Api.Channel;
    let url = 'https://example.org/';

    if (sender.username !== null) {
        url = `https://t.me/${sender.username}/${first.message.id}`;
    }

    const text = first.message.message ?? '';

    return {
        title: sender.title,
        url,
        text: renderMessageText(text, toLinkEntities(first.message.entities), links),
        mediaFiles: eventsGroupedResult.mediaFiles,
        sourceId: sender.id?.toJSNumber()
    };
}

export default class TelegramClientBot extends TelegramSource {
    private readonly stringSession: StringSession;
    private client: TelegramClient;
    private eventsGrouped: Map<number, eventsGrouped>;

    constructor(config: Config, logger: winston.Logger | null = null) {
        super(config, logger || _logger);

        this.eventsGrouped = new Map<number, eventsGrouped>();

        this.stringSession = new StringSession(this.config.session_name);

        this.client = new TelegramClient(this.stringSession, this.config.api_id, this.config.api_hash, {
            connectionRetries: 5,
            baseLogger: new CustomLogger(this.logger)
        });
    }

    private scheduleGroupedMessageProcessing(groupedId: number, groupedEvents: eventsGrouped): void {
        if (groupedEvents.timeout !== null) {
            clearTimeout(groupedEvents.timeout);
        }

        groupedEvents.timeout = setTimeout(() => {
            groupedEvents.timeout = null;
            groupedEvents.markReady?.();

            if (this.eventsGrouped.get(groupedId) !== groupedEvents) {
                return;
            }

            if (groupedEvents.events.length === 0) {
                this.eventsGrouped.delete(groupedId);
                return;
            }

            const nextGroupedEvents = createGroupedBatch();
            this.eventsGrouped.set(groupedId, nextGroupedEvents);
            this.scheduleGroupedMessageProcessing(groupedId, nextGroupedEvents);
        }, 5000);
    }

    private async processGroupedMessage(groupedId: number, groupedEvents: eventsGrouped): Promise<void> {
        await groupedEvents.ready;

        if (groupedEvents.events.length === 0) {
            return;
        }

        try {
            // All events are collected, now process them.
            for (const _event of groupedEvents.events) {
                await this.downloadMedia(_event, groupedEvents);
            }

            const eventsGroupedResult: eventsGroupedResult = {
                events: groupedEvents.events,
                mediaFiles: groupedEvents.mediaFiles
            };

            await this.dispatchNewMessage(eventsGroupedResult);
        } catch (error) {
            await this.removeMediaFiles(groupedEvents.mediaFiles);
            this.logger.error(`Failed to process grouped message ${groupedId}`, { error });
        }
    }

    init() {
        this.client.setLogLevel(<LogLevel>'error');

        this.client.addEventHandler(this._onNewMessage.bind(this), new NewMessage({}));

        return this.client.start({
            phoneNumber: async () => {
                assertInteractiveTty();

                const response = await prompts({
                    type: 'text',
                    name: 'phoneNumber',
                    message: 'Please enter your number: '
                });

                return response.phoneNumber;
            },
            password: async () => {
                assertInteractiveTty();

                const response = await prompts({
                    type: 'text',
                    name: 'password',
                    message: 'Please enter your password: '
                });

                return response.password;
            },
            phoneCode: async () => {
                assertInteractiveTty();

                const response = await prompts({
                    type: 'text',
                    name: 'phoneCode',
                    message: 'Please enter the code you received: '
                });

                return response.phoneCode;
            },
            onError: err => console.log(err)
        });
    }

    async downloadMedia(event: NewMessageEvent, eventsGrouped: eventsGrouped | eventsGroupedResult) {
        const msg = event.message;
        const ext: MediaExtension | undefined = msg.photo ? 'jpeg' : msg.video ? 'mp4' : undefined;

        if (ext === undefined) {
            return;
        }

        const file = this.newMediaFilePath(ext);
        let sink: FileSink | undefined;

        try {
            sink = new FileSink(await fs.open(file, 'w'));
            await this.client.downloadMedia(msg, { outputFile: sink } as DownloadMediaInterface);

            if (sink.bytesWritten === 0) {
                throw new Error('downloaded media is empty');
            }

            await sink.close();
            eventsGrouped.mediaFiles.push(file);
        } catch (error) {
            await sink?.close();
            await fs.rm(file, { force: true }).catch(() => {});
            this.logger.error('Failed to download media', { messageId: msg.id, error });
        }
    }

    async _NewMessageGrouped(event: NewMessageEvent) {
        const msg = event.message;
        if (msg.groupedId === null || msg.groupedId === undefined) {
            return;
        }

        const groupedId = msg.groupedId.toJSNumber();
        let groupedEvents = this.eventsGrouped.get(groupedId);

        if (groupedEvents === undefined) {
            groupedEvents = createGroupedBatch();
            this.eventsGrouped.set(groupedId, groupedEvents);
        }

        if (msg.message !== undefined && msg.message !== '') {
            // Add event with a message text first
            groupedEvents.events.unshift(event);
        } else {
            groupedEvents.events.push(event);
        }

        if (!groupedEvents.queued) {
            groupedEvents.queued = true;

            const target = groupedEvents;
            void enqueueForward(() => this.processGroupedMessage(groupedId, target)).catch(error => {
                this.logger.error(`Failed to process grouped message ${groupedId}`, { error });
            });
        }

        this.scheduleGroupedMessageProcessing(groupedId, groupedEvents);
    }

    async _onNewMessage(event: NewMessageEvent) {
        const msg = event.message;

        if (msg.action) {
            return;
        }

        const sender = await msg.getSender();

        if (!(sender instanceof Api.Channel)) {
            return;
        }

        if (!this.config.input_channel_ids.includes(sender.id.toJSNumber())) {
            return;
        }

        if (msg.groupedId !== null && msg.groupedId !== undefined) {
            await this._NewMessageGrouped(event);
            return;
        }

        void enqueueForward(() => this.processSingleMessage(event)).catch(error => {
            this.logger.error('Failed to process message', { error });
        });
    }

    private async processSingleMessage(event: NewMessageEvent): Promise<void> {
        const eventsGroupedResult: eventsGroupedResult = {
            events: [event],
            mediaFiles: []
        };

        try {
            await this.downloadMedia(event, eventsGroupedResult);
            await this.dispatchNewMessage(eventsGroupedResult);
        } catch (error) {
            await this.removeMediaFiles(eventsGroupedResult.mediaFiles);
            this.logger.error('Failed to process message', { error });
        }
    }

    /** Normalizes the grouped events and dispatches to listeners (then cleans up media). */
    private async dispatchNewMessage(eventsGroupedResult: eventsGroupedResult): Promise<void> {
        await this.dispatch(await buildForwardPayload(eventsGroupedResult, this.config.links));
    }
}
