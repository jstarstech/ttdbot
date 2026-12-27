import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, workspaceRoot } from './Config.js';
import DiscordClient from './DiscordClient.js';
import { DEFAULT_MEDIA_RETENTION_HOURS, MEDIA_RETENTION_SWEEP_INTERVAL_MS, removeStaleMedia } from './Housekeeping.js';
import logger, { configureLogger } from './Logger.js';
import TelegramSource, { isForwardQueueBusy } from './TelegramSource.js';
import TelegramClientBot from './TelegramClientBot.js';
import TelegramBotClient from './TelegramBotClient.js';

try {
    const config = await loadConfig();
    config.dataDir = path.resolve(workspaceRoot, config.dataDir);

    for (const dir of [
        config.dataDir,
        config.dataDir + '/logs',
        config.dataDir + '/telegram_media',
        config.dataDir + '/convert'
    ]) {
        await fs.mkdir(dir, { recursive: true });
    }

    configureLogger(config);

    logger.info(`Data directory ${config.dataDir}`);

    const mediaDirs = [config.dataDir + '/telegram_media', config.dataDir + '/convert'];
    const retentionMs = (config.media_retention_hours ?? DEFAULT_MEDIA_RETENTION_HOURS) * 60 * 60 * 1000;

    await removeStaleMedia(mediaDirs, retentionMs, logger);

    setInterval(() => {
        if (isForwardQueueBusy()) {
            logger.debug('Skipping stale media sweep while forwarding is busy');
            return;
        }

        void removeStaleMedia(mediaDirs, retentionMs, logger);
    }, MEDIA_RETENTION_SWEEP_INTERVAL_MS).unref();

    const discordClient = new DiscordClient(config);
    await discordClient.init();

    // Build the enabled ingest sources. The user-account source is on unless
    // explicitly disabled; the bot source is off unless explicitly enabled.
    const sourceFactories: (() => TelegramSource)[] = [];
    if (config.user_client?.enabled !== false) {
        sourceFactories.push(() => new TelegramClientBot(config));
    }
    if (config.bot?.enabled) {
        sourceFactories.push(() => new TelegramBotClient(config));
    }

    let startedSources = 0;
    for (const createSource of sourceFactories) {
        // A broken config or failed init of one source must not take down the others.
        try {
            const source = createSource();
            // Rejections are collected by TelegramSource.dispatch, which then keeps the media.
            source.addListener('newMessage', payload => discordClient.postMessage(payload));
            await source.init();
            startedSources++;
        } catch (error) {
            logger.error('Failed to start a Telegram source', { error });
        }
    }

    if (startedSources === 0) {
        logger.error('No Telegram sources started');
        process.exit(1);
    }
} catch (e) {
    logger.error(e);
    process.exit(1);
}
