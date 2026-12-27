import { describe, expect, test } from 'vitest';
import { renderMessageText } from '../Links';
import type { LinksConfig } from '../Config';

const on = (over: Partial<LinksConfig> = {}): LinksConfig => ({ enabled: true, ...over });

describe('renderMessageText', () => {
    test('leaves text unchanged when disabled or absent', () => {
        const entities = [{ offset: 0, length: 4, url: 'https://example.com' }];
        expect(renderMessageText('text', entities, undefined)).toBe('text');
        expect(renderMessageText('text', entities, { enabled: false })).toBe('text');
    });

    test('expands hidden text links to markdown', () => {
        expect(renderMessageText('see link now', [{ offset: 4, length: 4, url: 'https://example.com/a' }], on())).toBe(
            'see [link](https://example.com/a) now'
        );
    });

    test('applies multiple entities without shifting offsets', () => {
        const text = 'a b c';
        const entities = [
            { offset: 0, length: 1, url: 'https://a.test/' },
            { offset: 4, length: 1, url: 'https://c.test/' }
        ];
        expect(renderMessageText(text, entities, on())).toBe('[a](https://a.test/) b [c](https://c.test/)');
    });

    test('keeps anchor text for filtered or invalid hidden links', () => {
        expect(
            renderMessageText(
                'word',
                [{ offset: 0, length: 4, url: 'https://bad.test/x' }],
                on({ blocked_domains: ['bad.test'] })
            )
        ).toBe('word');
        expect(renderMessageText('word', [{ offset: 0, length: 4, url: 'not a url' }], on())).toBe('word');
        expect(renderMessageText('word', [{ offset: 0, length: 4, url: 'tg://resolve?domain=x' }], on())).toBe('word');
    });

    test('keeps allowed raw URLs and removes filtered raw URLs', () => {
        const text = 'go https://good.test/a now';
        const raw = [{ offset: 3, length: 19 }];
        const allowed = on({ allowed_domains: ['good.test'] });
        expect(renderMessageText(text, raw, allowed)).toBe(text);
        expect(renderMessageText(text, raw, on({ allowed_domains: ['other.test'] }))).toBe('go  now');
        expect(renderMessageText(text, raw, on({ blocked_domains: ['GOOD.test'] }))).toBe('go  now');
    });

    test('matches subdomains case-insensitively and lets blocked win over allowed', () => {
        const entities = [{ offset: 0, length: 1, url: 'https://Sub.Example.COM/x' }];
        expect(renderMessageText('x', entities, on({ allowed_domains: ['example.com'] }))).toBe(
            '[x](https://Sub.Example.COM/x)'
        );
        expect(
            renderMessageText('x', entities, on({ allowed_domains: ['example.com'], blocked_domains: ['EXAMPLE.com'] }))
        ).toBe('x');
    });

    test('canonicalizes trailing-dot and unicode domains before filtering', () => {
        const trailingDot = [{ offset: 0, length: 1, url: 'https://bad.test./x' }];
        expect(renderMessageText('x', trailingDot, on({ blocked_domains: ['bad.test'] }))).toBe('x');

        const unicode = [{ offset: 0, length: 1, url: 'https://пример.рф/x' }];
        expect(renderMessageText('x', unicode, on({ allowed_domains: ['пример.рф'] }))).toBe(
            '[x](https://пример.рф/x)'
        );
    });
});
