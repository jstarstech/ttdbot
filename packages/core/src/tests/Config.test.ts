import { beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs/promises';
import { loadConfig, workspaceRoot } from '../Config';

vi.mock('node:fs/promises', () => ({
    default: { readFile: vi.fn() }
}));

const readFile = fs.readFile as unknown as ReturnType<typeof vi.fn>;

const validYaml = `
dataDir: data
logLevel: info
api_id: 42
api_hash: hash
discord_bot_token: token
session_name: session
input_channel_ids: [555]
discord_channel: ["123"]
`;

describe('loadConfig', () => {
    beforeEach(() => {
        readFile.mockReset();
    });

    test('parses YAML config into an object', async () => {
        readFile.mockResolvedValue(validYaml);

        const config = await loadConfig('/some/config.yml');

        expect(config).toMatchObject({
            dataDir: 'data',
            logLevel: 'info',
            api_id: 42,
            discord_bot_token: 'token',
            discord_channel: ['123'],
            input_channel_ids: [555]
        });
        expect(readFile).toHaveBeenCalledWith('/some/config.yml', 'utf8');
    });

    test('defaults to the workspace config.yml path', async () => {
        readFile.mockResolvedValue(validYaml);

        await loadConfig();

        expect(readFile).toHaveBeenCalledWith(workspaceRoot + '/config.yml', 'utf8');
    });

    test('rejects on invalid YAML', async () => {
        readFile.mockResolvedValue('foo: [unclosed');

        await expect(loadConfig('/bad.yml')).rejects.toBeInstanceOf(Error);
    });

    test('rejects numeric discord_channel ids', async () => {
        readFile.mockResolvedValue(validYaml.replace('["123"]', '[123]'));
        await expect(loadConfig('/bad.yml')).rejects.toThrow(/discord_channel/);

        readFile.mockResolvedValue(validYaml.replace('["123"]', '[1234567890123456789]'));
        await expect(loadConfig('/bad.yml')).rejects.toThrow(/discord_channel/);
    });

    test('rejects blank, null, and non-string discord_channel entries', async () => {
        for (const entry of ['""', '"   "', 'null', 'true']) {
            readFile.mockResolvedValue(validYaml.replace('["123"]', `[${entry}]`));
            await expect(loadConfig('/bad.yml')).rejects.toThrow(/discord_channel/);
        }
    });

    test('accepts a quoted snowflake discord_channel id', async () => {
        readFile.mockResolvedValue(validYaml.replace('["123"]', '["1234567890123456789"]'));

        const config = await loadConfig('/some/config.yml');

        expect(config.discord_channel).toEqual(['1234567890123456789']);
    });

    test('rejects a missing or empty discord_channel', async () => {
        readFile.mockResolvedValue(validYaml.replace('discord_channel: ["123"]', 'discord_channel: []'));
        await expect(loadConfig('/bad.yml')).rejects.toThrow(/discord_channel/);

        readFile.mockResolvedValue(validYaml.replace('discord_channel: ["123"]\n', ''));
        await expect(loadConfig('/bad.yml')).rejects.toThrow(/discord_channel/);
    });

    test('rejects a missing or non-list input_channel_ids when the user client is enabled', async () => {
        readFile.mockResolvedValue(validYaml.replace('input_channel_ids: [555]', 'input_channel_ids: 555'));
        await expect(loadConfig('/bad.yml')).rejects.toThrow(/input_channel_ids/);

        readFile.mockResolvedValue(validYaml.replace('input_channel_ids: [555]\n', ''));
        await expect(loadConfig('/bad.yml')).rejects.toThrow(/input_channel_ids/);
    });

    test('rejects an invalid api_id when the user client is enabled', async () => {
        readFile.mockResolvedValue(validYaml.replace('api_id: 42', 'api_id: 0'));

        await expect(loadConfig('/bad.yml')).rejects.toThrow(/api_id/);
    });

    test('does not require user-client fields when that source is disabled', async () => {
        readFile.mockResolvedValue(`
dataDir: data
logLevel: info
discord_bot_token: token
discord_channel: ["123"]
user_client:
  enabled: false
`);

        const config = await loadConfig('/bot-only.yml');

        expect(config.discord_channel).toEqual(['123']);
    });

    test('rejects malformed bot lists', async () => {
        readFile.mockResolvedValue(`${validYaml}bot:\n  enabled: true\n  token: t\n  allowed_user_ids: nope\n`);

        await expect(loadConfig('/bad.yml')).rejects.toThrow(/bot\.allowed_user_ids/);
    });

    test('accepts a positive integer media_retention_hours', async () => {
        readFile.mockResolvedValue(`${validYaml}media_retention_hours: 72\n`);

        const config = await loadConfig('/some/config.yml');

        expect(config.media_retention_hours).toBe(72);
    });

    test('rejects invalid media_retention_hours', async () => {
        readFile.mockResolvedValue(`${validYaml}media_retention_hours: 0\n`);
        await expect(loadConfig('/bad.yml')).rejects.toThrow(/media_retention_hours/);

        readFile.mockResolvedValue(`${validYaml}media_retention_hours: "24"\n`);
        await expect(loadConfig('/bad.yml')).rejects.toThrow(/media_retention_hours/);
    });

    test('accepts valid links config and keeps it optional by default', async () => {
        readFile.mockResolvedValue(
            `${validYaml}links:\n  enabled: true\n  allowed_domains: [example.com]\n  blocked_domains: [bad.test]\n`
        );
        const withLinks = await loadConfig('/some/config.yml');
        expect(withLinks.links).toEqual({
            enabled: true,
            allowed_domains: ['example.com'],
            blocked_domains: ['bad.test']
        });

        readFile.mockResolvedValue(validYaml);
        const withoutLinks = await loadConfig('/some/config.yml');
        expect(withoutLinks.links).toBeUndefined();
    });

    test('rejects malformed links config', async () => {
        for (const block of [
            'links: true\n',
            'links:\n  enabled: "yes"\n',
            'links:\n  allowed_domains: example.com\n',
            'links:\n  blocked_domains: [""]\n'
        ]) {
            readFile.mockResolvedValue(`${validYaml}${block}`);
            await expect(loadConfig('/bad.yml')).rejects.toThrow(/links/);
        }
    });
});
