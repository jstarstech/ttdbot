import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    initUserSource: vi.fn(),
    initBotSource: vi.fn(),
    removeStaleMedia: vi.fn(),
    config: {
        dataDir: './data',
        logLevel: 'info',
        user_client: { enabled: true },
        bot: { enabled: true } // enabled without a token: the constructor throws
    }
}));

vi.mock('../Config', () => ({
    loadConfig: async () => mocks.config,
    workspaceRoot: '/tmp/ttdbot'
}));

vi.mock('node:fs/promises', () => ({
    default: { mkdir: vi.fn() }
}));

vi.mock('../Logger', () => ({
    default: mocks.logger,
    configureLogger: vi.fn()
}));

vi.mock('../Housekeeping', () => ({
    DEFAULT_MEDIA_RETENTION_HOURS: 24,
    MEDIA_RETENTION_SWEEP_INTERVAL_MS: 3_600_000,
    removeStaleMedia: mocks.removeStaleMedia
}));

vi.mock('../DiscordClient', () => ({
    default: class {
        init = vi.fn();
    }
}));

vi.mock('../TelegramClientBot', () => ({
    default: class {
        addListener = vi.fn();
        init = mocks.initUserSource;
    }
}));

vi.mock('../TelegramBotClient', () => ({
    default: class {
        constructor() {
            throw new Error('bot.token is required when the bot source is enabled');
        }
        addListener = vi.fn();
        init = mocks.initBotSource;
    }
}));

describe('main', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
        vi.clearAllMocks();
        mocks.config.dataDir = './data';
        mocks.removeStaleMedia.mockResolvedValue(undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('starts the user-account source when the optional bot source is misconfigured', async () => {
        await import('../main');

        expect(mocks.removeStaleMedia).toHaveBeenCalledWith(
            ['/tmp/ttdbot/data/telegram_media', '/tmp/ttdbot/data/convert'],
            24 * 60 * 60 * 1000,
            mocks.logger,
            expect.any(Number),
            expect.any(Function)
        );
        expect(mocks.initUserSource).toHaveBeenCalledTimes(1);
        expect(mocks.initBotSource).not.toHaveBeenCalled();
        expect(mocks.logger.error).toHaveBeenCalledWith(
            'Failed to start a Telegram source',
            expect.objectContaining({ error: expect.any(Error) })
        );
    });

    test('interval sweep runs while a forward job is in flight', async () => {
        const { enqueueForward } = await import('../TelegramSource');
        let finish!: () => void;
        const job = enqueueForward(() => new Promise<void>(resolve => (finish = resolve)));

        await import('../main');
        expect(mocks.removeStaleMedia).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(mocks.removeStaleMedia).toHaveBeenCalledTimes(2);

        finish();
        await job;
    });
});
