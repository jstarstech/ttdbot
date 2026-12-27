import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Api } from 'telegram';
import fs from 'node:fs/promises';
import TelegramClientBot from '../TelegramClientBot';
import { forwardQueueIdle } from '../TelegramSource';
import { Config } from '../Config.js';
import { ForwardPayload } from '../types.js';
import winston from 'winston';

vi.mock('node:fs/promises', () => ({
    default: { open: vi.fn(), rm: vi.fn() }
}));

const mockConfig: Config = {
    dataDir: '/mock/data/dir',
    logLevel: '',
    api_id: 0,
    api_hash: '',
    discord_bot_token: '',
    session_name: '',
    input_channel_ids: [],
    discord_channel: []
};

const mockLogger = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    log: vi.fn()
} as unknown as winston.Logger;

// Drain pending microtasks (dispatch awaits getSender → media write → listeners → cleanup).
const flush = async (n = 6): Promise<void> => {
    for (let i = 0; i < n; i++) {
        await Promise.resolve();
    }
};

describe('TelegramClientBot', () => {
    let telegramClientBot: TelegramClientBot;

    beforeEach(() => {
        vi.useFakeTimers();
        telegramClientBot = Object.create(TelegramClientBot.prototype) as TelegramClientBot;
        telegramClientBot['config'] = mockConfig;
        telegramClientBot['logger'] = mockLogger;
        telegramClientBot['eventsGrouped'] = new Map<number, never>();
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    test('cleans up grouped state even if processing fails', async () => {
        const groupedId = 123;
        const event = {
            message: {
                groupedId: {
                    toJSNumber: () => groupedId
                },
                message: 'hello',
                id: 1
            }
        };

        vi.spyOn(telegramClientBot, 'downloadMedia').mockRejectedValue(new Error('boom'));
        const onNewMessage = vi.fn();
        telegramClientBot.on('newMessage', onNewMessage);

        await (telegramClientBot as any)._NewMessageGrouped(event);
        await vi.advanceTimersByTimeAsync(5000);
        await Promise.resolve();

        expect(telegramClientBot['eventsGrouped'].has(groupedId)).toBe(true);
        expect(onNewMessage).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(5000);
        await Promise.resolve();

        expect(telegramClientBot['eventsGrouped'].has(groupedId)).toBe(false);
    });

    test('forwards an album before a later single message', async () => {
        const sender = Object.create(Api.Channel.prototype);
        sender.id = { toJSNumber: () => 555 };
        sender.title = 'Test';
        sender.username = null;

        telegramClientBot['config'] = { ...mockConfig, input_channel_ids: [555] };
        vi.spyOn(telegramClientBot, 'downloadMedia').mockResolvedValue(undefined);
        const order: string[] = [];
        telegramClientBot.on('newMessage', (payload: ForwardPayload) => {
            order.push(payload.text);
        });

        const makeEvent = (id: number, message: string, groupedId: unknown) => ({
            message: { id, message, groupedId, getSender: vi.fn().mockResolvedValue(sender) }
        });

        await telegramClientBot._onNewMessage(makeEvent(1, 'album caption', { toJSNumber: () => 42 }) as never);
        await telegramClientBot._onNewMessage(makeEvent(2, 'after album', null) as never);

        expect(order).toEqual([]);
        await vi.advanceTimersByTimeAsync(5000);
        await forwardQueueIdle();

        expect(order).toEqual(['album caption', 'after album']);
    });

    test('keeps the rest of an album when one item fails and removes its partial file', async () => {
        const open = fs.open as unknown as ReturnType<typeof vi.fn>;
        const rm = fs.rm as unknown as ReturnType<typeof vi.fn>;
        open.mockReset();
        rm.mockReset();
        rm.mockResolvedValue(undefined);
        open.mockImplementation(
            async (file: string) =>
                ({
                    file,
                    writeFile: vi.fn().mockResolvedValue(undefined),
                    close: vi.fn().mockResolvedValue(undefined)
                }) as never
        );

        const sender = Object.create(Api.Channel.prototype);
        sender.title = 'Test';
        sender.username = null;
        sender.id = { toJSNumber: () => 555 };

        const makeEvent = (id: number, caption: string) => ({
            message: {
                id,
                groupedId: { toJSNumber: () => 1 },
                message: caption,
                photo: {},
                getSender: vi.fn().mockResolvedValue(sender)
            }
        });

        telegramClientBot['client'] = {
            downloadMedia: vi
                .fn()
                .mockRejectedValueOnce(new Error('network'))
                .mockImplementationOnce(
                    async (_msg: unknown, params: { outputFile?: { write(c: Uint8Array): Promise<void> } }) => {
                        await params.outputFile?.write(Buffer.from('ok'));
                    }
                )
        } as never;

        const onNewMessage = vi.fn();
        telegramClientBot.on('newMessage', onNewMessage);
        const groupedEvents = {
            events: [makeEvent(1, 'album caption'), makeEvent(2, '')],
            mediaFiles: [] as string[],
            timeout: null
        };

        await (telegramClientBot as any).processGroupedMessage(1, groupedEvents);

        const failedFile = open.mock.calls[0][0];
        const deliveredFile = open.mock.calls[1][0];
        expect(onNewMessage).toHaveBeenCalledTimes(1);
        expect(onNewMessage.mock.calls[0][0]).toMatchObject({
            text: 'album caption',
            mediaFiles: [deliveredFile]
        });
        // Failed item's partial file is removed; the delivered file is cleaned after dispatch.
        expect(rm.mock.calls.map((call: unknown[]) => call[0])).toEqual([failedFile, deliveredFile]);
    });

    test('expands hidden text links when links are enabled', async () => {
        telegramClientBot['config'] = { ...mockConfig, links: { enabled: true } };

        const sender = Object.create(Api.Channel.prototype);
        sender.id = { toJSNumber: () => 555 };
        sender.title = 'Test';
        sender.username = 'mychan';

        const onNewMessage = vi.fn();
        telegramClientBot.on('newMessage', onNewMessage);

        await (telegramClientBot as any).processSingleMessage({
            message: {
                id: 7,
                message: 'see link now',
                entities: [{ className: 'MessageEntityTextUrl', offset: 4, length: 4, url: 'https://example.com/a' }],
                getSender: vi.fn().mockResolvedValue(sender)
            }
        });

        expect(onNewMessage).toHaveBeenCalledWith(
            expect.objectContaining({ text: 'see [link](https://example.com/a) now' })
        );
    });

    test('removes already downloaded files when album processing throws', async () => {
        const open = fs.open as unknown as ReturnType<typeof vi.fn>;
        const rm = fs.rm as unknown as ReturnType<typeof vi.fn>;
        open.mockReset();
        rm.mockReset();
        rm.mockResolvedValue(undefined);
        open.mockImplementation(
            async (file: string) =>
                ({
                    file,
                    writeFile: vi.fn().mockResolvedValue(undefined),
                    close: vi.fn().mockResolvedValue(undefined)
                }) as never
        );

        telegramClientBot['client'] = {
            downloadMedia: vi
                .fn()
                .mockImplementation(
                    async (_msg: unknown, params: { outputFile?: { write(c: Uint8Array): Promise<void> } }) => {
                        await params.outputFile?.write(Buffer.from('ok'));
                    }
                )
        } as never;

        const groupedEvents = {
            events: [
                {
                    message: {
                        id: 5,
                        groupedId: { toJSNumber: () => 1 },
                        message: '',
                        video: {},
                        // buildForwardPayload cannot read the sender -> throws after download.
                        getSender: vi.fn().mockResolvedValue(undefined)
                    }
                }
            ],
            mediaFiles: [] as string[],
            timeout: null
        };

        await (telegramClientBot as any).processGroupedMessage(1, groupedEvents);

        expect(mockLogger.error).toHaveBeenCalledWith(
            'Failed to process grouped message 1',
            expect.objectContaining({ error: expect.any(Error) })
        );
        expect(rm).toHaveBeenCalledWith(open.mock.calls[0][0], { force: true });
    });

    test('keeps late grouped events in a new batch while the previous batch is processing', async () => {
        const groupedId = 123;
        let firstDownloadResolve: () => void = () => undefined;
        let secondDownloadResolve: () => void = () => undefined;
        const firstDownload = new Promise<void>(resolve => {
            firstDownloadResolve = resolve;
        });
        const secondDownload = new Promise<void>(resolve => {
            secondDownloadResolve = resolve;
        });
        const sender = { title: 'Test', username: null };
        const event1 = {
            message: {
                groupedId: {
                    toJSNumber: () => groupedId
                },
                message: 'first',
                id: 1,
                getSender: vi.fn().mockResolvedValue(sender)
            }
        };
        const event2 = {
            message: {
                groupedId: {
                    toJSNumber: () => groupedId
                },
                message: 'second',
                id: 2,
                getSender: vi.fn().mockResolvedValue(sender)
            }
        };

        const downloadMediaSpy = vi
            .spyOn(telegramClientBot, 'downloadMedia')
            .mockImplementationOnce(async () => firstDownload)
            .mockImplementationOnce(async () => secondDownload);
        const onNewMessage = vi.fn();
        telegramClientBot.on('newMessage', onNewMessage);

        await (telegramClientBot as any)._NewMessageGrouped(event1);
        await vi.advanceTimersByTimeAsync(5000);
        await Promise.resolve();

        await (telegramClientBot as any)._NewMessageGrouped(event2);
        await Promise.resolve();
        await Promise.resolve();

        firstDownloadResolve();
        await flush();

        expect(telegramClientBot['eventsGrouped'].has(groupedId)).toBe(true);
        expect(downloadMediaSpy).toHaveBeenCalledTimes(1);
        expect(onNewMessage).toHaveBeenCalledTimes(1);

        secondDownloadResolve();
        await flush();

        await vi.advanceTimersByTimeAsync(5000);
        await flush();

        expect(downloadMediaSpy).toHaveBeenCalledTimes(2);
        expect(onNewMessage).toHaveBeenCalledTimes(2);
        expect(telegramClientBot['eventsGrouped'].has(groupedId)).toBe(true);

        await vi.advanceTimersByTimeAsync(5000);
        await Promise.resolve();
        await Promise.resolve();
    });
});

describe('TelegramClientBot._onNewMessage', () => {
    let telegramClientBot: TelegramClientBot;

    function makeBot(config: Config): TelegramClientBot {
        const bot = Object.create(TelegramClientBot.prototype) as TelegramClientBot;
        bot['config'] = config;
        bot['logger'] = mockLogger;
        bot['eventsGrouped'] = new Map<number, never>();
        return bot;
    }

    function makeChannelEvent(channelId: number, groupedId: unknown = null) {
        const sender = Object.create(Api.Channel.prototype);
        sender.id = { toJSNumber: () => channelId };

        return {
            message: {
                id: 1,
                groupedId,
                message: 'hello',
                getSender: vi.fn().mockResolvedValue(sender)
            }
        };
    }

    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('forwards a message from a listed channel', async () => {
        telegramClientBot = makeBot({ ...mockConfig, input_channel_ids: [555] });
        const downloadMedia = vi.spyOn(telegramClientBot, 'downloadMedia').mockResolvedValue(undefined);
        const onNewMessage = vi.fn();
        telegramClientBot.on('newMessage', onNewMessage);

        await telegramClientBot._onNewMessage(makeChannelEvent(555) as never);
        await forwardQueueIdle();

        expect(downloadMedia).toHaveBeenCalledTimes(1);
        expect(onNewMessage).toHaveBeenCalledWith(expect.objectContaining({ mediaFiles: [] }));
    });

    test('ignores a message from a channel that is not in the list', async () => {
        telegramClientBot = makeBot({ ...mockConfig, input_channel_ids: [555] });
        const downloadMedia = vi.spyOn(telegramClientBot, 'downloadMedia').mockResolvedValue(undefined);
        const onNewMessage = vi.fn();
        telegramClientBot.on('newMessage', onNewMessage);

        await telegramClientBot._onNewMessage(makeChannelEvent(999) as never);

        expect(downloadMedia).not.toHaveBeenCalled();
        expect(onNewMessage).not.toHaveBeenCalled();
    });

    test('routes a grouped message to the grouped handler', async () => {
        telegramClientBot = makeBot({ ...mockConfig, input_channel_ids: [555] });
        const grouped = vi.spyOn(telegramClientBot, '_NewMessageGrouped').mockResolvedValue(undefined);
        const onNewMessage = vi.fn();
        telegramClientBot.on('newMessage', onNewMessage);

        await telegramClientBot._onNewMessage(makeChannelEvent(555, { toJSNumber: () => 1 }) as never);

        expect(grouped).toHaveBeenCalledTimes(1);
        expect(onNewMessage).not.toHaveBeenCalled();
    });

    test('ignores service messages with an action', async () => {
        telegramClientBot = makeBot({ ...mockConfig, input_channel_ids: [555] });
        const downloadMedia = vi.spyOn(telegramClientBot, 'downloadMedia').mockResolvedValue(undefined);
        const onNewMessage = vi.fn();
        telegramClientBot.on('newMessage', onNewMessage);

        const sender = Object.create(Api.Channel.prototype);
        sender.id = { toJSNumber: () => 555 };

        const event = {
            message: {
                id: 1,
                groupedId: null,
                action: {},
                getSender: vi.fn().mockResolvedValue(sender)
            }
        };

        await telegramClientBot._onNewMessage(event as never);

        expect(downloadMedia).not.toHaveBeenCalled();
        expect(onNewMessage).not.toHaveBeenCalled();
    });

    test('removes downloaded media when single-message payload building throws', async () => {
        telegramClientBot = makeBot({ ...mockConfig, input_channel_ids: [555] });

        const open = fs.open as unknown as ReturnType<typeof vi.fn>;
        const rm = fs.rm as unknown as ReturnType<typeof vi.fn>;
        open.mockReset();
        rm.mockReset();
        rm.mockResolvedValue(undefined);
        open.mockImplementation(
            async (file: string) =>
                ({
                    file,
                    writeFile: vi.fn().mockResolvedValue(undefined),
                    close: vi.fn().mockResolvedValue(undefined)
                }) as never
        );

        telegramClientBot['client'] = {
            downloadMedia: vi.fn().mockImplementation(
                async (_msg: unknown, params: { outputFile?: { write(c: Uint8Array): Promise<void> } }) => {
                    await params.outputFile?.write(Buffer.from('ok'));
                }
            )
        } as never;

        const sender = Object.create(Api.Channel.prototype);
        sender.id = { toJSNumber: () => 555 };

        const event = {
            message: {
                id: 5,
                groupedId: null,
                message: '',
                video: {},
                getSender: vi
                    .fn()
                    .mockResolvedValueOnce(sender)
                    .mockResolvedValueOnce(undefined)
            }
        };

        await telegramClientBot._onNewMessage(event as never);
        await forwardQueueIdle();

        expect(mockLogger.error).toHaveBeenCalledWith(
            'Failed to process message',
            expect.objectContaining({ error: expect.any(Error) })
        );
        expect(rm).toHaveBeenCalledWith(open.mock.calls[0][0], { force: true });
    });

    test('forwards the caption when a gramjs media download fails', async () => {
        telegramClientBot = makeBot({ ...mockConfig, input_channel_ids: [555] });

        const open = fs.open as unknown as ReturnType<typeof vi.fn>;
        const rm = fs.rm as unknown as ReturnType<typeof vi.fn>;
        open.mockReset();
        rm.mockReset();
        rm.mockResolvedValue(undefined);
        open.mockResolvedValue({
            writeFile: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined)
        });
        telegramClientBot['client'] = {
            downloadMedia: vi.fn().mockRejectedValue(new Error('network'))
        } as never;

        const sender = Object.create(Api.Channel.prototype);
        sender.id = { toJSNumber: () => 555 };
        sender.title = 'Test';
        sender.username = null;

        const event = {
            message: {
                id: 1,
                groupedId: null,
                message: 'caption survives',
                video: {},
                getSender: vi.fn().mockResolvedValue(sender)
            }
        };

        const onNewMessage = vi.fn();
        telegramClientBot.on('newMessage', onNewMessage);

        await telegramClientBot._onNewMessage(event as never);
        await forwardQueueIdle();

        expect(onNewMessage).toHaveBeenCalledWith(
            expect.objectContaining({ text: 'caption survives', mediaFiles: [] })
        );
        expect(rm).toHaveBeenCalledWith(open.mock.calls[0][0], { force: true });
    });
});

describe('TelegramClientBot media cleanup', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('removes downloaded media only after all listeners finish', async () => {
        const bot = Object.create(TelegramClientBot.prototype) as TelegramClientBot;
        bot['config'] = mockConfig;
        bot['logger'] = mockLogger;
        bot['eventsGrouped'] = new Map<number, never>();

        const rm = fs.rm as unknown as ReturnType<typeof vi.fn>;
        rm.mockReset();

        const order: string[] = [];
        rm.mockImplementation(async () => {
            order.push('rm');
        });

        bot.on('newMessage', async () => {
            order.push('listener-start');
            await Promise.resolve();
            order.push('listener-end');
        });

        await (bot as any).dispatchNewMessage({
            events: [{ message: { id: 1, message: '', getSender: async () => ({ title: 'T', username: null }) } }],
            mediaFiles: ['/data/telegram_media/a.jpeg', '/data/telegram_media/b.mp4']
        });

        // Listener fully completes before any file is removed.
        expect(order).toEqual(['listener-start', 'listener-end', 'rm', 'rm']);
        expect(rm).toHaveBeenCalledWith('/data/telegram_media/a.jpeg', { force: true });
        expect(rm).toHaveBeenCalledWith('/data/telegram_media/b.mp4', { force: true });
    });

    test('keeps downloaded media when a listener reports a failed forward', async () => {
        const bot = Object.create(TelegramClientBot.prototype) as TelegramClientBot;
        bot['config'] = mockConfig;
        bot['logger'] = mockLogger;
        bot['eventsGrouped'] = new Map<number, never>();

        const rm = fs.rm as unknown as ReturnType<typeof vi.fn>;
        rm.mockReset();

        bot.on('newMessage', async () => {
            throw new Error('Discord delivery failed');
        });

        await (bot as any).dispatchNewMessage({
            events: [{ message: { id: 1, message: '', getSender: async () => ({ title: 'T', username: null }) } }],
            mediaFiles: ['/data/telegram_media/a.jpeg']
        });

        expect(rm).not.toHaveBeenCalled();
    });
});

describe('TelegramClientBot.init login', () => {
    function makeBot(client: unknown): TelegramClientBot {
        const bot = Object.create(TelegramClientBot.prototype) as TelegramClientBot;
        bot['config'] = mockConfig;
        bot['logger'] = mockLogger;
        bot['client'] = client as never;
        return bot;
    }

    test('fails with a clear error instead of prompting when stdin is not a TTY', async () => {
        const params = { phoneNumber: vi.fn(), password: vi.fn(), phoneCode: vi.fn() };
        const bot = makeBot({
            setLogLevel: vi.fn(),
            addEventHandler: vi.fn(),
            start: vi.fn().mockImplementation(async (options: typeof params) => {
                Object.assign(params, options);
            })
        });

        const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

        try {
            await (bot as any).init();

            for (const callback of [params.phoneNumber, params.password, params.phoneCode]) {
                await expect(callback()).rejects.toThrow(/stdin is not a TTY.*session_name/s);
            }
        } finally {
            if (original) {
                Object.defineProperty(process.stdin, 'isTTY', original);
            } else {
                delete (process.stdin as { isTTY?: boolean }).isTTY;
            }
        }
    });

    test('starts without touching login callbacks when the session is authorized', async () => {
        const start = vi.fn().mockResolvedValue(undefined);
        const bot = makeBot({ setLogLevel: vi.fn(), addEventHandler: vi.fn(), start });

        await (bot as any).init();

        expect(start).toHaveBeenCalledTimes(1);
    });
});

describe('TelegramClientBot.downloadMedia', () => {
    const open = fs.open as unknown as ReturnType<typeof vi.fn>;
    const rm = fs.rm as unknown as ReturnType<typeof vi.fn>;

    function makeBot(client: unknown): TelegramClientBot {
        const bot = Object.create(TelegramClientBot.prototype) as TelegramClientBot;
        bot['config'] = mockConfig;
        bot['logger'] = mockLogger;
        bot['client'] = client as never;
        return bot;
    }

    const newGrouped = () => ({ events: [], mediaFiles: [] as string[], timeout: null });
    let handle: { writeFile: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };

    type OutputParams = { outputFile?: { write(chunk: Uint8Array): Promise<void> } };

    beforeEach(() => {
        vi.clearAllMocks();
        handle = { writeFile: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };
        open.mockResolvedValue(handle);
        rm.mockResolvedValue(undefined);
    });

    test('streams a downloaded photo into telegram_media and records its path', async () => {
        const downloadMedia = vi.fn().mockImplementation(async (_msg: unknown, params: OutputParams) => {
            await params.outputFile?.write(Buffer.from('img'));
        });
        const bot = makeBot({ downloadMedia });
        const grouped = newGrouped();

        await (bot as any).downloadMedia({ message: { id: 1, photo: {} } }, grouped);

        const [writtenPath] = open.mock.calls[0];
        expect(writtenPath).toMatch(/^\/mock\/data\/dir\/telegram_media\/[0-9A-Z]{35}\.jpeg$/);
        expect(open).toHaveBeenCalledWith(writtenPath, 'w');
        expect(handle.writeFile).toHaveBeenCalledWith(Buffer.from('img'));
        expect(handle.close).toHaveBeenCalled();
        expect(grouped.mediaFiles).toEqual([writtenPath]);
    });

    test('streams a downloaded video as an mp4', async () => {
        const downloadMedia = vi.fn().mockImplementation(async (_msg: unknown, params: OutputParams) => {
            await params.outputFile?.write(Buffer.from('vid'));
        });
        const bot = makeBot({ downloadMedia });
        const grouped = newGrouped();

        await (bot as any).downloadMedia({ message: { id: 2, video: {} } }, grouped);

        const [writtenPath] = open.mock.calls[0];
        expect(writtenPath).toMatch(/^\/mock\/data\/dir\/telegram_media\/[0-9A-Z]{35}\.mp4$/);
        expect(grouped.mediaFiles).toEqual([writtenPath]);
    });

    test('removes the partial file and logs when the download fails', async () => {
        const bot = makeBot({ downloadMedia: vi.fn().mockRejectedValue(new Error('network')) });
        const grouped = newGrouped();

        await (bot as any).downloadMedia({ message: { id: 3, video: {} } }, grouped);

        const [writtenPath] = open.mock.calls[0];
        expect(grouped.mediaFiles).toEqual([]);
        expect(rm).toHaveBeenCalledWith(writtenPath, { force: true });
        expect(mockLogger.error).toHaveBeenCalledWith(
            'Failed to download media',
            expect.objectContaining({ messageId: 3, error: expect.any(Error) })
        );
    });

    test('skips the download entirely for messages without photo or video', async () => {
        const downloadMedia = vi.fn();
        const bot = makeBot({ downloadMedia });
        const grouped = newGrouped();

        await (bot as any).downloadMedia({ message: { id: 4, message: 'text only' } }, grouped);

        expect(downloadMedia).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
        expect(grouped.mediaFiles).toEqual([]);
    });

    test('logs and skips when no media bytes were downloaded', async () => {
        const bot = makeBot({ downloadMedia: vi.fn().mockResolvedValue(undefined) });
        const grouped = newGrouped();

        await (bot as any).downloadMedia({ message: { id: 7, photo: {} } }, grouped);

        expect(grouped.mediaFiles).toEqual([]);
        expect(rm).toHaveBeenCalledWith(expect.stringMatching(/\.jpeg$/), { force: true });
        expect(mockLogger.error).toHaveBeenCalledWith(
            'Failed to download media',
            expect.objectContaining({ messageId: 7 })
        );
    });
});
