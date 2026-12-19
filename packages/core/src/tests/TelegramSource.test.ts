import { beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs/promises';
import TelegramSource from '../TelegramSource';
import { Config } from '../Config.js';
import { ForwardPayload } from '../types.js';
import winston from 'winston';

vi.mock('node:fs/promises', () => ({
    default: { rm: vi.fn() }
}));

const config = { dataDir: '/mock/data' } as Config;
const mockLogger = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    log: vi.fn()
} as unknown as winston.Logger;

class TestSource extends TelegramSource {
    async init(): Promise<void> {}

    publish(payload: ForwardPayload): Promise<void> {
        return this.dispatch(payload);
    }
}

describe('TelegramSource.dispatch', () => {
    const rm = fs.rm as unknown as ReturnType<typeof vi.fn>;
    let source: TestSource;
    let listener: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.clearAllMocks();
        source = new TestSource(config, mockLogger);
        listener = vi.fn();
        source.on('newMessage', listener);
    });

    const payload = (over: Partial<ForwardPayload>): ForwardPayload => ({
        title: 'Channel',
        url: 'https://t.me/c/1',
        text: 'hello',
        mediaFiles: [],
        ...over
    });

    test('skips a payload with empty text and no media', async () => {
        await source.publish(payload({ text: '' }));

        expect(listener).not.toHaveBeenCalled();
        expect(rm).not.toHaveBeenCalled();
        expect(mockLogger.debug).toHaveBeenCalledWith('Skipping empty payload', { url: 'https://t.me/c/1' });
    });

    test('treats whitespace-only text as empty', async () => {
        await source.publish(payload({ text: '  \n\t ' }));

        expect(listener).not.toHaveBeenCalled();
    });

    test('treats undefined text as empty without crashing', async () => {
        await source.publish(payload({ text: undefined as never }));

        expect(listener).not.toHaveBeenCalled();
    });

    test('dispatches text-only content', async () => {
        await source.publish(payload({ text: 'hi' }));

        expect(listener).toHaveBeenCalledTimes(1);
        expect(rm).not.toHaveBeenCalled();
    });

    test('dispatches media-only content and removes it after listeners finish', async () => {
        const order: string[] = [];
        rm.mockResolvedValue(undefined);
        listener.mockImplementation(async () => {
            order.push('listener');
        });

        await source.publish(payload({ text: '', mediaFiles: ['/mock/data/telegram_media/a.jpeg'] }));

        expect(listener).toHaveBeenCalledTimes(1);
        expect(rm).toHaveBeenCalledWith('/mock/data/telegram_media/a.jpeg', { force: true });
        expect(mockLogger.debug).not.toHaveBeenCalled();
        expect(order).toEqual(['listener']);
    });
});
