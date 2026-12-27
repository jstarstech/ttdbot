import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { GrammyError } from 'grammy';
import fs from 'node:fs/promises';
import TelegramBotClient from '../TelegramBotClient';
import { forwardQueueIdle } from '../TelegramSource';
import { Config } from '../Config.js';
import { ForwardPayload } from '../types.js';
import winston from 'winston';

vi.mock('node:fs/promises', () => ({
    default: { open: vi.fn(), copyFile: vi.fn(), rm: vi.fn() }
}));

const mockLogger = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    log: vi.fn()
} as unknown as winston.Logger;

const baseConfig = {
    dataDir: '/mock/data/dir',
    logLevel: '',
    api_id: 0,
    api_hash: '',
    discord_bot_token: '',
    session_name: '',
    input_channel_ids: [],
    discord_channel: [],
    bot: { token: 'x', allowed_user_ids: [111], allowed_chat_ids: [-100222] }
} as unknown as Config;

// Build an instance without running the constructor (which creates a real grammY Bot).
function makeBot(config: Config = baseConfig): TelegramBotClient {
    const bot = Object.create(TelegramBotClient.prototype) as TelegramBotClient;
    bot['config'] = config;
    bot['logger'] = mockLogger;
    bot['albums'] = new Map();
    bot['token'] = 'TEST_TOKEN';
    bot['apiRoot'] = 'https://api.telegram.org';
    return bot;
}

const flush = async (n = 6): Promise<void> => {
    for (let i = 0; i < n; i++) {
        await Promise.resolve();
    }
};

describe('TelegramBotClient allowlist', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('forwards a text DM from an allow-listed user', async () => {
        const bot = makeBot();
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);

        await (bot as any).handle({
            msg: { message_id: 5, text: 'hello' },
            chat: { id: 111, type: 'private' },
            from: { id: 111, first_name: 'Max' }
        });
        await forwardQueueIdle();

        expect(onNewMessage).toHaveBeenCalledWith({
            title: 'Max',
            url: 'https://example.org/',
            text: 'hello',
            mediaFiles: [],
            sourceId: 111
        });
    });

    test('handle returns without waiting for the listener to finish', async () => {
        const bot = makeBot();
        let release!: () => void;
        const listener = vi.fn(
            () =>
                new Promise<void>(resolve => {
                    release = resolve;
                })
        );
        bot.on('newMessage', listener);

        await (bot as any).handle({
            msg: { message_id: 5, text: 'slow' },
            chat: { id: 111, type: 'private' },
            from: { id: 111, first_name: 'Max' }
        });
        await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));

        release();
        await forwardQueueIdle();
    });

    test('accepts a channel post from an allow-listed chat', async () => {
        const bot = makeBot();
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);

        await (bot as any).handle({
            msg: { message_id: 9, text: 'news' },
            chat: { id: -100222, type: 'channel', title: 'My Channel', username: 'mychan' }
        });

        expect(onNewMessage).toHaveBeenCalledWith({
            title: 'My Channel',
            url: 'https://t.me/mychan/9',
            text: 'news',
            mediaFiles: [],
            sourceId: -100222
        });
    });

    test('expands hidden text links when links are enabled', async () => {
        const bot = makeBot({ ...baseConfig, links: { enabled: true } });
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);

        await (bot as any).handle({
            msg: {
                message_id: 9,
                text: 'see link now',
                entities: [{ type: 'text_link', offset: 4, length: 4, url: 'https://example.com/a' }]
            },
            chat: { id: -100222, type: 'channel', title: 'My Channel', username: 'mychan' }
        });
        await forwardQueueIdle();

        expect(onNewMessage).toHaveBeenCalledWith(
            expect.objectContaining({ text: 'see [link](https://example.com/a) now' })
        );
    });

    test('removes blocked raw URLs when links are enabled', async () => {
        const bot = makeBot({
            ...baseConfig,
            links: { enabled: true, blocked_domains: ['bad.test'] }
        });
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);

        await (bot as any).handle({
            msg: {
                message_id: 10,
                text: 'go https://bad.test/a now',
                entities: [{ type: 'url', offset: 3, length: 18 }]
            },
            chat: { id: -100222, type: 'channel', title: 'My Channel', username: 'mychan' }
        });
        await forwardQueueIdle();

        expect(onNewMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'go  now' }));
    });

    test('ignores messages from non-allow-listed sources', async () => {
        const bot = makeBot();
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);

        await (bot as any).handle({
            msg: { message_id: 1, text: 'spam' },
            chat: { id: 999, type: 'private' },
            from: { id: 999 }
        });

        expect(onNewMessage).not.toHaveBeenCalled();
    });

    test('ignores an allow-listed user posting in a group chat', async () => {
        const bot = makeBot();
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);

        await (bot as any).handle({
            msg: { message_id: 2, text: 'group chatter' },
            chat: { id: -100333, type: 'supergroup', title: 'Some group' },
            from: { id: 111 }
        });

        expect(onNewMessage).not.toHaveBeenCalled();
    });
});

describe('TelegramBotClient.downloadMedia', () => {
    const open = fs.open as unknown as ReturnType<typeof vi.fn>;
    const rm = fs.rm as unknown as ReturnType<typeof vi.fn>;
    const copyFile = fs.copyFile as unknown as ReturnType<typeof vi.fn>;
    let handle: { writeFile: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };

    beforeEach(() => {
        vi.clearAllMocks();
        handle = { writeFile: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };
        open.mockResolvedValue(handle);
        rm.mockResolvedValue(undefined);
        copyFile.mockResolvedValue(undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    test('streams the largest photo into a file and saves it', async () => {
        const bot = makeBot();
        const getFile = vi.fn().mockResolvedValue({ file_path: 'photos/file.jpg' });
        const fetchMock = vi
            .fn()
            .mockResolvedValue({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
        vi.stubGlobal('fetch', fetchMock);

        const result = await (bot as any).downloadMedia({
            msg: { photo: [{ file_id: 'small' }, { file_id: 'large' }] },
            api: { getFile }
        });

        expect(getFile).toHaveBeenCalledWith('large');
        expect(fetchMock).toHaveBeenCalledWith(
            'https://api.telegram.org/file/botTEST_TOKEN/photos/file.jpg',
            expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
        expect(result).toEqual({
            status: 'ok',
            file: expect.stringMatching(/^\/mock\/data\/dir\/telegram_media\/[0-9A-Z]{35}\.jpeg$/)
        });
        expect(open).toHaveBeenCalledWith(result.file, 'w');
        expect(handle.writeFile).toHaveBeenCalledTimes(1);
        expect(handle.close).toHaveBeenCalledTimes(1);
    });

    test.each([404, 500])('returns failed and removes the partial file on HTTP %i', async status => {
        const bot = makeBot();
        const getFile = vi.fn().mockResolvedValue({ file_path: 'photos/file.jpg' });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status })));

        const result = await (bot as any).downloadMedia({
            msg: { photo: [{ file_id: 'p' }] },
            api: { getFile }
        });

        expect(result).toEqual({ status: 'failed', kind: 'photo' });
        expect(open).not.toHaveBeenCalled();
        expect(rm).toHaveBeenCalledWith(expect.stringMatching(/\.jpeg$/), { force: true });
        expect(mockLogger.error).toHaveBeenCalledWith(
            `Failed to download bot media (jpeg): file download failed: ${status}`
        );
    });

    test('streams response chunks into the file without buffering the whole response', async () => {
        const bot = makeBot();
        const getFile = vi.fn().mockResolvedValue({ file_path: 'videos/file.mp4' });
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(new Uint8Array([1, 2]));
                controller.enqueue(new Uint8Array([3]));
                controller.close();
            }
        });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 200 })));

        const result = await (bot as any).downloadMedia({
            msg: { video: { file_id: 'v' } },
            api: { getFile }
        });

        expect(result).toEqual({ status: 'ok', file: expect.stringMatching(/\.mp4$/) });
        expect(handle.writeFile).toHaveBeenCalledTimes(2);
        expect(handle.writeFile.mock.calls[0][0]).toEqual(new Uint8Array([1, 2]));
        expect(handle.writeFile.mock.calls[1][0]).toEqual(new Uint8Array([3]));
    });

    test('returns failed and logs when getFile rejects (e.g. over 20 MB on cloud)', async () => {
        const bot = makeBot();
        const getFile = vi.fn().mockRejectedValue(new Error('file is too big'));

        const result = await (bot as any).downloadMedia({
            msg: { video: { file_id: 'big' } },
            api: { getFile }
        });

        expect(result).toEqual({ status: 'failed', kind: 'video' });
        expect(open).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalled();
    });

    test('downloads a video sent as a document (file)', async () => {
        const bot = makeBot();
        const getFile = vi.fn().mockResolvedValue({ file_path: 'documents/file.mp4' });
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer })
        );

        const result = await (bot as any).downloadMedia({
            msg: { document: { file_id: 'doc', mime_type: 'video/mp4' } },
            api: { getFile }
        });

        expect(getFile).toHaveBeenCalledWith('doc');
        expect(result).toEqual({ status: 'ok', file: expect.stringMatching(/\.mp4$/) });
    });

    test('keeps the real extension of an image document', async () => {
        const bot = makeBot();
        const getFile = vi.fn().mockResolvedValue({ file_path: 'documents/file.png' });
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer })
        );

        const result = await (bot as any).downloadMedia({
            msg: { document: { file_id: 'png', mime_type: 'image/png' } },
            api: { getFile }
        });

        expect(result).toEqual({ status: 'ok', file: expect.stringMatching(/\.png$/) });
    });

    test('treats an image format Discord cannot preview as unsupported', async () => {
        const bot = makeBot();

        const result = await (bot as any).downloadMedia({
            msg: { document: { file_id: 'heic', mime_type: 'image/heic' } },
            api: { getFile: vi.fn() }
        });

        expect(result).toEqual({ status: 'unsupported', kind: 'document(image/heic)' });
    });

    test('fetches a --local absolute path from api_files_url, stripping the server dir', async () => {
        const bot = makeBot({
            ...baseConfig,
            bot: {
                ...baseConfig.bot,
                api_server_dir: '/var/lib/telegram-bot-api',
                api_files_url: 'http://localhost:8082'
            }
        } as unknown as Config);
        const getFile = vi.fn().mockResolvedValue({ file_path: '/var/lib/telegram-bot-api/TOK/videos/file_0.mp4' });
        const fetchMock = vi
            .fn()
            .mockResolvedValue({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2]).buffer });
        vi.stubGlobal('fetch', fetchMock);

        const result = await (bot as any).downloadMedia({
            msg: { video: { file_id: 'v' } },
            api: { getFile }
        });

        expect(fetchMock).toHaveBeenCalledWith(
            'http://localhost:8082/TOK/videos/file_0.mp4',
            expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
        expect(result).toEqual({ status: 'ok', file: expect.stringMatching(/\.mp4$/) });
    });

    test('copies an absolute path from the shared filesystem without HTTP', async () => {
        const bot = makeBot({
            ...baseConfig,
            bot: {
                ...baseConfig.bot,
                api_server_dir: '/var/lib/telegram-bot-api'
            }
        } as unknown as Config);
        const source = '/var/lib/telegram-bot-api/TOK/videos/file_0.mp4';
        const getFile = vi.fn().mockResolvedValue({ file_path: source });
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        const result = await (bot as any).downloadMedia({
            msg: { video: { file_id: 'v' } },
            api: { getFile }
        });

        expect(fetchMock).not.toHaveBeenCalled();
        expect(copyFile).toHaveBeenCalledWith(source, expect.stringMatching(/\.mp4$/));
        expect(result).toEqual({
            status: 'ok',
            file: copyFile.mock.calls[0][1]
        });
    });

    test('returns unsupported for a sticker', async () => {
        const bot = makeBot();

        const result = await (bot as any).downloadMedia({
            msg: { sticker: {} },
            api: { getFile: vi.fn() }
        });

        expect(result).toEqual({ status: 'unsupported', kind: 'sticker' });
    });

    test('returns unsupported for a document with a non-media mime type', async () => {
        const bot = makeBot();

        const result = await (bot as any).downloadMedia({
            msg: { document: { file_id: 'd', mime_type: 'audio/mpeg' } },
            api: { getFile: vi.fn() }
        });

        expect(result).toEqual({ status: 'unsupported', kind: 'document(audio/mpeg)' });
    });

    test('fails instead of hanging when the download never responds', async () => {
        vi.useFakeTimers();
        const bot = makeBot();
        const getFile = vi.fn().mockResolvedValue({ file_path: 'photos/file.jpg' });
        vi.stubGlobal(
            'fetch',
            vi.fn().mockImplementation((_url: string, init?: { signal?: AbortSignal }) => {
                return new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
                });
            })
        );

        const pending = (bot as any).downloadMedia({
            msg: { photo: [{ file_id: 'p' }] },
            api: { getFile }
        });
        await vi.advanceTimersByTimeAsync(30_000);

        await expect(pending).resolves.toEqual({ status: 'failed', kind: 'photo' });
        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to download bot media (jpeg)'));
        expect(rm).toHaveBeenCalledWith(expect.stringMatching(/\.jpeg$/), { force: true });
    });

    test('fails instead of hanging when the response body stalls', async () => {
        vi.useFakeTimers();
        const bot = makeBot();
        const getFile = vi.fn().mockResolvedValue({ file_path: 'photos/file.jpg' });
        const stalledBody = new ReadableStream({ pull: () => new Promise(() => {}) });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stalledBody, { status: 200 })));

        const pending = (bot as any).downloadMedia({
            msg: { photo: [{ file_id: 'p' }] },
            api: { getFile }
        });
        await vi.advanceTimersByTimeAsync(30_000);

        await expect(pending).resolves.toEqual({ status: 'failed', kind: 'photo' });
        expect(rm).toHaveBeenCalledWith(expect.stringMatching(/\.jpeg$/), { force: true });
    });

    test('returns none when the message has no media', async () => {
        const bot = makeBot();

        const result = await (bot as any).downloadMedia({
            msg: { text: 'no media here' },
            api: { getFile: vi.fn() }
        });

        expect(result).toEqual({ status: 'none' });
    });
});

describe('TelegramBotClient album grouping', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    test('batches media_group items and dispatches once after the debounce', async () => {
        const bot = makeBot();
        vi.spyOn(bot as any, 'downloadMedia')
            .mockResolvedValueOnce({ status: 'ok', file: '/m/a.jpeg' })
            .mockResolvedValueOnce({ status: 'ok', file: '/m/b.jpeg' });
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);

        const item = (id: number, caption?: string) => ({
            msg: { message_id: id, media_group_id: 'G', caption, photo: [{ file_id: `f${id}` }] },
            chat: { id: -100222, username: 'mychan' }
        });

        await (bot as any).handle(item(1, 'album caption'));
        await (bot as any).handle(item(2));

        expect(onNewMessage).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(5000);
        await flush();

        expect(onNewMessage).toHaveBeenCalledTimes(1);
        const payload = onNewMessage.mock.calls[0][0];
        expect(payload.mediaFiles).toEqual(['/m/a.jpeg', '/m/b.jpeg']);
        expect(payload.text).toBe('album caption');
        expect(payload.url).toBe('https://t.me/mychan/1');
    });

    test('forwards an album before a later single message', async () => {
        const bot = makeBot();
        vi.spyOn(bot as any, 'downloadMedia').mockResolvedValue({ status: 'ok', file: '/m/a.jpeg' });
        const order: string[] = [];
        bot.on('newMessage', (payload: ForwardPayload) => {
            order.push(payload.text);
        });

        await (bot as any).handle({
            msg: { message_id: 1, media_group_id: 'G', caption: 'album caption', photo: [{ file_id: 'f1' }] },
            chat: { id: -100222, username: 'mychan' }
        });
        await (bot as any).handle({
            msg: { message_id: 2, text: 'after album' },
            chat: { id: -100222, username: 'mychan' }
        });

        expect(order).toEqual([]);
        await vi.advanceTimersByTimeAsync(5000);
        await forwardQueueIdle();

        expect(order).toEqual(['album caption', 'after album']);
    });

    test('groups an album even when a media download outlasts the debounce', async () => {
        const bot = makeBot();
        const slow = (file: string) => () =>
            new Promise<{ status: 'ok'; file: string }>(resolve =>
                setTimeout(() => resolve({ status: 'ok', file }), 6000)
            );
        vi.spyOn(bot as any, 'downloadMedia')
            .mockImplementationOnce(slow('/m/a.jpeg'))
            .mockImplementationOnce(slow('/m/b.jpeg'));
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);

        const item = (id: number) => ({
            msg: { message_id: id, media_group_id: 'G', photo: [{ file_id: `f${id}` }] },
            chat: { id: -100222, username: 'mychan' }
        });

        // grammY handles updates one at a time: the next update starts only after handle() resolves.
        let chain = Promise.resolve();
        const deliver = (ctx: object) => (chain = chain.then(() => (bot as any).handle(ctx)));
        deliver(item(1));
        deliver(item(2));

        await vi.advanceTimersByTimeAsync(20_000);
        await chain;

        expect(onNewMessage).toHaveBeenCalledTimes(1);
        expect(onNewMessage.mock.calls[0][0].mediaFiles).toEqual(['/m/a.jpeg', '/m/b.jpeg']);
    });

    const makeApi = () => ({
        sendMessage: vi.fn().mockResolvedValue({ message_id: 42 }),
        editMessageText: vi.fn().mockResolvedValue(true),
        getFile: vi.fn()
    });

    const dmCtx = (msg: object, api = makeApi()) => ({
        msg: { message_id: 5, ...msg },
        chat: { id: 111, type: 'private' },
        from: { id: 111, first_name: 'Max' },
        api,
        reply: vi.fn().mockResolvedValue(undefined)
    });

    test('mixed album: one summary status message', async () => {
        vi.useFakeTimers();
        const bot = makeBot();
        bot.on('newMessage', vi.fn());
        const api = makeApi();
        // First item: ok photo; second: unsupported audio. Stub downloadMedia directly.
        vi.spyOn(bot as any, 'downloadMedia')
            .mockResolvedValueOnce({ status: 'ok', file: '/mock/a.jpeg' })
            .mockResolvedValueOnce({ status: 'unsupported', kind: 'audio' });

        await (bot as any).handle(dmCtx({ media_group_id: 'g1', caption: 'trip' }, api));
        await (bot as any).handle(dmCtx({ media_group_id: 'g1', audio: {} }, api));
        await vi.advanceTimersByTimeAsync(5000);

        expect(api.sendMessage).toHaveBeenCalledTimes(1);
        // Anchored to the representative (caption-bearing) item of the album.
        expect(api.sendMessage).toHaveBeenCalledWith(111, '📤 Processing album (1 items)…', {
            reply_parameters: { message_id: 5 }
        });
        expect(api.editMessageText).toHaveBeenCalledWith(111, 42, '✅ Delivered 1 of 2 items; skipped: audio');
        vi.useRealTimers();
    });

    test('all-unsupported album with no caption: reject reply, no dispatch', async () => {
        vi.useFakeTimers();
        const bot = makeBot();
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);
        const api = makeApi();
        vi.spyOn(bot as any, 'downloadMedia').mockResolvedValue({ status: 'unsupported', kind: 'audio' });

        const ctx = dmCtx({ media_group_id: 'g2', audio: {} }, api);
        await (bot as any).handle(ctx);
        await vi.advanceTimersByTimeAsync(5000);
        await forwardQueueIdle();

        expect(ctx.reply).toHaveBeenCalledWith('⚠️ Unsupported content (audio) — nothing to forward', {
            reply_parameters: { message_id: 5 }
        });
        expect(onNewMessage).not.toHaveBeenCalled();
        expect(api.sendMessage).not.toHaveBeenCalled();
        vi.useRealTimers();
    });
});

describe('TelegramBotClient API reachability', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    test('logs an actionable error when the Bot API endpoint is unreachable', async () => {
        const bot = makeBot();
        bot['apiRoot'] = 'http://localhost:8081';
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed')));

        await (bot as any).warnIfApiUnreachable();

        expect(mockLogger.error).toHaveBeenCalledWith(
            expect.stringContaining('Bot API unreachable at http://localhost:8081'),
            expect.anything()
        );
    });

    test('stays quiet when the endpoint responds at all', async () => {
        const bot = makeBot();
        // A live Bot API server 404s on its root path — reachable is all that matters.
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));

        await (bot as any).warnIfApiUnreachable();

        expect(mockLogger.error).not.toHaveBeenCalled();
    });
});

describe('TelegramBotClient fatal polling failure', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    const grammyError = (errorCode: number) =>
        new GrammyError(
            'Call to getUpdates failed',
            { ok: false, error_code: errorCode, description: 'test error' } as never,
            'getUpdates',
            {}
        );

    function makePollingBot(start: ReturnType<typeof vi.fn>): TelegramBotClient {
        const bot = makeBot();
        bot['bot'] = {
            on: vi.fn(),
            catch: vi.fn(),
            init: vi.fn().mockResolvedValue(undefined),
            start,
            botInfo: { username: 'TestBot' }
        } as never;
        vi.spyOn(bot as any, 'warnIfApiUnreachable').mockResolvedValue(undefined);
        return bot;
    }

    test('exits non-zero with a token message on 401 Unauthorized', async () => {
        vi.clearAllMocks();
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        const error = grammyError(401);
        const bot = makePollingBot(vi.fn().mockRejectedValue(error));

        await (bot as any).init();
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('401 Unauthorized'), { error });
    });

    test('exits non-zero with a conflict message on 409 Conflict', async () => {
        vi.clearAllMocks();
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        const error = grammyError(409);
        const bot = makePollingBot(vi.fn().mockRejectedValue(error));

        await (bot as any).init();
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('409 Conflict'), { error });
    });

    test('exits non-zero on any other fatal polling error', async () => {
        vi.clearAllMocks();
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        const error = new Error('unexpected');
        const bot = makePollingBot(vi.fn().mockRejectedValue(error));

        await (bot as any).init();
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

        expect(mockLogger.error).toHaveBeenCalledWith('Telegram bot polling stopped fatally', { error });
    });

    test('does not exit while long polling is running', async () => {
        vi.clearAllMocks();
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        const bot = makePollingBot(vi.fn().mockReturnValue(new Promise(() => {})));

        await (bot as any).init();
        await Promise.resolve();

        expect(exit).not.toHaveBeenCalled();
    });
});

describe('TelegramBotClient DM status replies', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    const makeApi = () => ({
        sendMessage: vi.fn().mockResolvedValue({ message_id: 42 }),
        editMessageText: vi.fn().mockResolvedValue(true),
        getFile: vi.fn()
    });

    const dmCtx = (msg: object, api = makeApi()) => ({
        msg: { message_id: 5, ...msg },
        chat: { id: 111, type: 'private' },
        from: { id: 111, first_name: 'Max' },
        api,
        reply: vi.fn().mockResolvedValue(undefined)
    });

    test('unsupported DM with no caption: reject reply, no dispatch', async () => {
        const bot = makeBot();
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);
        const ctx = dmCtx({ sticker: {} });

        await (bot as any).handle(ctx);
        await forwardQueueIdle();

        expect(ctx.reply).toHaveBeenCalledWith('⚠️ Unsupported content (sticker) — nothing to forward', {
            reply_parameters: { message_id: 5 }
        });
        expect(onNewMessage).not.toHaveBeenCalled();
        expect(ctx.api.sendMessage).not.toHaveBeenCalled();
    });

    test('text-only DM: status message created and finalized ✅ Delivered', async () => {
        const bot = makeBot();
        bot.on('newMessage', vi.fn());
        const ctx = dmCtx({ text: 'hello' });

        await (bot as any).handle(ctx);
        await forwardQueueIdle();

        expect(ctx.api.sendMessage).toHaveBeenCalledWith(111, '📤 Forwarding to Discord…', {
            reply_parameters: { message_id: 5 }
        });
        expect(ctx.api.editMessageText).toHaveBeenCalledWith(111, 42, '✅ Delivered');
    });

    test('unsupported media with caption: caption forwards, final notes the skip', async () => {
        const bot = makeBot();
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);
        const ctx = dmCtx({ sticker: {}, caption: 'look' });

        await (bot as any).handle(ctx);
        await forwardQueueIdle();

        expect(onNewMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'look', mediaFiles: [] }));
        expect(ctx.api.editMessageText).toHaveBeenCalledWith(111, 42, '✅ Delivered (text only; skipped: sticker)');
    });

    test('listener failure status surfaces as ❌ final', async () => {
        const bot = makeBot();
        bot.on('newMessage', (payload: ForwardPayload) => {
            payload.onStatus?.({ stage: 'failed', reason: 'Discord send error' });
        });
        const ctx = dmCtx({ text: 'hello' });

        await (bot as any).handle(ctx);
        await forwardQueueIdle();

        expect(ctx.api.editMessageText).toHaveBeenCalledWith(111, 42, '❌ Failed: Discord send error');
    });

    test('channel post gets no replies or status messages', async () => {
        const bot = makeBot();
        bot.on('newMessage', vi.fn());
        const api = makeApi();
        const ctx = {
            msg: { message_id: 9, text: 'news' },
            chat: { id: -100222, type: 'channel', title: 'My Channel', username: 'mychan' },
            api,
            reply: vi.fn()
        };

        await (bot as any).handle(ctx);
        await forwardQueueIdle();

        expect(ctx.reply).not.toHaveBeenCalled();
        expect(api.sendMessage).not.toHaveBeenCalled();
    });

    test('empty channel post (no text, no media) is not dispatched', async () => {
        const bot = makeBot();
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);

        await (bot as any).handle({
            msg: { message_id: 9 },
            chat: { id: -100222, type: 'channel' },
            api: makeApi(),
            reply: vi.fn()
        });
        await forwardQueueIdle();

        expect(onNewMessage).not.toHaveBeenCalled();
    });

    test('video download fails with no caption: status finalizes ❌ Failed, no dispatch', async () => {
        const bot = makeBot();
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);
        vi.spyOn(bot as any, 'downloadMedia').mockResolvedValue({ status: 'failed', kind: 'video' });
        const ctx = dmCtx({ video: { file_id: 'v' } });

        await (bot as any).handle(ctx);
        await forwardQueueIdle();

        expect(ctx.api.editMessageText).toHaveBeenCalledWith(111, 42, '❌ Failed to fetch the video');
        expect(onNewMessage).not.toHaveBeenCalled();
    });

    test('video download fails but caption present: dispatches text-only, ✅ Delivered notes the failure', async () => {
        const bot = makeBot();
        const onNewMessage = vi.fn();
        bot.on('newMessage', onNewMessage);
        vi.spyOn(bot as any, 'downloadMedia').mockResolvedValue({ status: 'failed', kind: 'video' });
        const ctx = dmCtx({ video: { file_id: 'v' }, caption: 'look' });

        await (bot as any).handle(ctx);
        await forwardQueueIdle();

        expect(onNewMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'look', mediaFiles: [] }));
        expect(ctx.api.editMessageText).toHaveBeenCalledWith(
            111,
            42,
            '✅ Delivered (text only; media download failed)'
        );
    });
});
