import type { LinksConfig } from './Config.js';

export interface LinkEntity {
    offset: number;
    length: number;
    /** Present for hidden text links; omitted for raw URL entities. */
    url?: string;
}

function canonicalDomain(domain: string): string {
    const cleaned = domain
        .trim()
        .toLowerCase()
        .replace(/^\.+|\.+$/g, '');

    try {
        return new URL(`http://${cleaned}`).hostname;
    } catch {
        return cleaned;
    }
}

function hostAllowed(hostname: string, links: LinksConfig): boolean {
    const host = hostname.toLowerCase().replace(/\.+$/, '');
    const matches = (domain: string) => {
        const normalized = canonicalDomain(domain);

        return host === normalized || host.endsWith('.' + normalized);
    };

    if ((links.blocked_domains ?? []).some(matches)) {
        return false;
    }

    const allowed = links.allowed_domains ?? [];

    return allowed.length === 0 || allowed.some(matches);
}

function parsedHost(target: string): string | undefined {
    try {
        const url = new URL(target);

        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            return undefined;
        }

        return url.hostname;
    } catch {
        return undefined;
    }
}

export function renderMessageText(text: string, entities: LinkEntity[], links?: LinksConfig): string {
    if (!links?.enabled) {
        return text;
    }

    let result = text;

    for (const entity of [...entities].sort((a, b) => b.offset - a.offset)) {
        const end = entity.offset + entity.length;

        if (entity.offset < 0 || entity.length <= 0 || end > text.length) {
            continue;
        }

        const slice = text.slice(entity.offset, end);
        const hidden = entity.url !== undefined;
        const target = entity.url ?? slice;
        const host = parsedHost(target);

        if (hidden) {
            if (host !== undefined && hostAllowed(host, links)) {
                result = result.slice(0, entity.offset) + `[${slice}](${target})` + result.slice(end);
            }
        } else if (host === undefined || !hostAllowed(host, links)) {
            result = result.slice(0, entity.offset) + result.slice(end);
        }
    }

    return result;
}
