// SPDX-License-Identifier: MPL-2.0

const credentials = ['api_key', 'apikey', 'access_token', 'accesstoken', 'token',
    'x-emby-token', 'x-mediabrowser-token', 'authorization', 'x-emby-authorization', 'password', 'pw', 'secret'];
const invalidUrlCharacters = /[\u0000-\u0020\u007f\\#]/;
const decodeQuery = value => decodeURIComponent(value.replace(/\+/g, ' '));

export function safePath(path) {
    if (invalidUrlCharacters.test(path))
        return false;
    try {
        const decoded = decodeURIComponent(path);
        return !/[\u0000-\u001f\u007f\\]/.test(decoded)
            && decoded.split('/').every(component => component !== '.' && component !== '..');
    } catch (error) {
        return false;
    }
}

function origin(scheme, authority) {
    return scheme.toLowerCase() + '//' + authority.toLowerCase()
        .replace(scheme.toLowerCase() === 'https:' ? /:0*443$/ : /:0*80$/, '');
}

// Jellyfin sends both relative stream URLs and absolute URLs. Keep the exact
// approved authority and preserve the reverse-proxy prefix on relative URLs.
export function mediaUrl(value, server) {
    if (typeof value !== 'string' || !value || invalidUrlCharacters.test(value) || value.startsWith('//'))
        throw new Error('invalid_stream_url');
    const pattern = /^(https?:)\/\/([^/?#]+)/i;
    const absolute = pattern.exec(value);
    const base = pattern.exec(server);
    if (!base)
        throw new Error('invalid_stream_url');
    if (absolute && origin(absolute[1], absolute[2]) !== origin(base[1], base[2]))
        throw new Error('cross_origin_stream');
    if (!absolute && /^[a-z][a-z0-9+.-]*:/i.test(value))
        throw new Error('invalid_stream_url');
    const relative = absolute ? value.slice(absolute[0].length) : value;
    const separator = relative.indexOf('?');
    const path = separator < 0 ? relative : relative.slice(0, separator);
    const parameters = [];
    if (!path || path === '/' || !safePath(path))
        throw new Error('invalid_stream_url');
    try {
        if (separator >= 0) {
            for (const pair of relative.slice(separator + 1).split('&')) {
                if (!pair)
                    continue;
                const equal = pair.indexOf('=');
                const key = decodeQuery(equal < 0 ? pair : pair.slice(0, equal)).toLowerCase();
                if (credentials.includes(key))
                    continue;
                parameters.push({ key: key, value: equal < 0 ? '' : decodeQuery(pair.slice(equal + 1)), pair: pair });
            }
        }
    } catch (error) {
        throw new Error('invalid_stream_url');
    }
    const rooted = '/' + path.replace(/^\/+/, '');
    const basePath = server.slice(base[0].length);
    const prefix = absolute || basePath && rooted.startsWith(basePath + '/') ? base[0] : server;
    return { path: prefix + rooted, parameters: parameters };
}

export function mediaHref(url, overrides = {}) {
    const keys = Object.keys(overrides);
    const query = url.parameters.filter(parameter => !keys.includes(parameter.key)).map(parameter => parameter.pair)
        .concat(keys.map(key => encodeURIComponent(key) + '=' + encodeURIComponent(overrides[key])));
    return url.path + (query.length ? '?' + query.join('&') : '');
}
