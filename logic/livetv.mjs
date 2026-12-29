// SPDX-License-Identifier: MPL-2.0
// Live TV: the lineup, the guide by window, what is on now, and the server's
// live stream sessions (sdk/provider.d.ts LiveTvOperations).

import { array, id, object, programme, time } from './items.mjs';

const hour = 3600000;
const maxGuideChannels = 100;
const maxGuideSpan = 24 * hour;
// A page of guide rows; a 24-hour window over 100 channels fits in a few.
const guidePage = 2000;
const maxGuidePages = 8;

function iso(ms) {
    return new Date(ms).toISOString();
}

function window(args) {
    const start = args.startMs;
    const end = args.endMs;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start
        || end - start > maxGuideSpan)
        throw new Error('invalid_window');
    const ids = array(args.channelIds);
    if (!ids.length || ids.length > maxGuideChannels || ids.some(value => !id(value)))
        throw new Error('invalid_channels');
    return { start: start, end: end, ids: Array.from(new Set(ids)) };
}

export function createLiveTv({ request, userRecord, userId, page }) {
    // Offered only while this user can watch at least one channel: a server
    // with Live TV switched on but no tuner has nothing to show.
    function available(host) {
        return request(host, 'GET', userRecord()).then(user => {
            const policy = object(user && user.Policy) ? user.Policy : {};
            if (policy.EnableLiveTvAccess === false)
                return false;
            return request(host, 'GET', '/LiveTv/Channels', { UserId: userId, Limit: 1, AddCurrentProgram: false,
                EnableImages: false, EnableUserData: false })
                .then(result => {
                    if (Array.isArray(result.Items) && result.Items.length)
                        return true;
                    if (Number.isSafeInteger(result.TotalRecordCount) && result.TotalRecordCount >= 0)
                        return result.TotalRecordCount > 0;
                    if (Array.isArray(result.Items))
                        return false;
                    throw new Error('invalid_response');
                }, error => {
                    if (['http_403', 'http_404', 'http_410'].includes(error.message)) return false;
                    throw error;
                });
        });
    }

    function channels(args, host) {
        const first = args.offset !== undefined && args.offset !== null && !args.cursor ? args.offset
            : args.cursor ? Number(args.cursor) : 0;
        if (!Number.isSafeInteger(first) || first < 0 || (args.cursor && !/^\d+$/.test(String(args.cursor))))
            throw new Error('invalid_cursor');
        const limit = Math.min(Math.max(Number.isSafeInteger(args.limit) ? args.limit || 100 : 100, 1), 100);
        return request(host, 'GET', '/LiveTv/Channels', {
            UserId: userId, StartIndex: first, Limit: limit, IsFavorite: args.favoritesOnly ? true : undefined,
            EnableFavoriteSorting: args.favoritesFirst ? true : undefined,
            SortBy: args.sort === 'name' ? 'SortName' : undefined, AddCurrentProgram: true, EnableUserData: true,
            EnableImageTypes: 'Primary', ImageTypeLimit: 1
        }).then(result => page(result, first, limit, true));
    }

    function guide(args, host) {
        const span = window(args);
        const cells = new Map();
        function fetch(startIndex, pages) {
            return request(host, 'POST', '/LiveTv/Programs', {}, {
                UserId: userId, ChannelIds: span.ids, MinEndDate: iso(span.start), MaxStartDate: iso(span.end),
                SortBy: ['StartDate'], StartIndex: startIndex, Limit: guidePage,
                EnableTotalRecordCount: false, EnableImages: true, ImageTypeLimit: 1, EnableImageTypes: ['Primary'],
                EnableUserData: false
            }).then(result => {
                const rows = array(result.Items);
                for (const raw of rows) {
                    const cell = programme(raw);
                    // Half-open: a programme ending exactly at the start is not in the window.
                    if (cell && cell.endMs > span.start && cell.startMs < span.end && span.ids.includes(cell.channelId))
                        cells.set(cell.id, cell);
                }
                if (rows.length < guidePage || pages + 1 >= maxGuidePages)
                    return;
                return fetch(startIndex + rows.length, pages + 1);
            });
        }
        return fetch(0, 0).then(() => ({
            programmes: Array.from(cells.values()).sort((a, b) => a.startMs - b.startMs
                || (a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0)
                || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        }));
    }

    function onNow(args, host) {
        const limit = Math.min(Math.max(Number.isSafeInteger(args.limit) ? args.limit || 24 : 24, 1), 100);
        return request(host, 'GET', '/LiveTv/Programs/Recommended', {
            UserId: userId, IsAiring: true, Limit: limit, EnableTotalRecordCount: false,
            Fields: 'ChannelInfo,Overview', EnableImageTypes: 'Primary,Thumb', ImageTypeLimit: 1, EnableUserData: false
        }).then(result => {
            const rows = page(Array.isArray(result) ? result : array(result.Items), 0, limit);
            const now = Date.now();
            // The server's notion of "airing" is a moment old by the time it lands.
            const items = rows.items.filter(row => !row.endMs || row.endMs > now).slice(0, limit);
            return { items: items, total: null, cursor: null, exhausted: true };
        });
    }

    function guideRange(args, host) {
        return request(host, 'GET', '/LiveTv/GuideInfo').then(result => {
            const start = time(result.StartDate);
            const end = time(result.EndDate);
            if (!start || !end || end <= start)
                throw new Error('invalid_response');
            return { startMs: start, endMs: end };
        });
    }

    // Open streams by PlaySessionId, so stop can release the tuner or
    // transcode behind them; zapping stops one channel before the next.
    const sessions = new Map();
    function closeUnused(host, info, selected) {
        const active = new Set(Array.from(sessions.values(), session => session.liveStreamId));
        active.add(id(selected && selected.LiveStreamId));
        const unused = new Set(array(info && info.MediaSources).filter(source => source && source.RequiresClosing === true)
            .map(source => id(source.LiveStreamId)).filter(key => key && !active.has(key)));
        // No stop report will follow for these IDs. Stay within the host's request limit and retry here.
        return Array.from(unused).reduce((pending, key) => {
            const close = () => request(host, 'POST', '/LiveStreams/Close', { LiveStreamId: key });
            return pending.then(close).catch(close).catch(() => host.log('warn', 'Unused tuner close failed', {}));
        }, Promise.resolve());
    }
    function opened(playSessionId, source, transcoding, live) {
        if (playSessionId && source.RequiresClosing === true && id(source.LiveStreamId))
            sessions.set(playSessionId, { liveStreamId: source.LiveStreamId, transcoding: transcoding, live: live });
        else if (playSessionId && transcoding)
            sessions.set(playSessionId, { liveStreamId: '', transcoding: true, live: live });
        while (sessions.size > 16)
            sessions.delete(sessions.keys().next().value);
    }
    function session(playSessionId) {
        return sessions.get(playSessionId);
    }
    function close(host, playSessionId, deviceId) {
        const open = sessions.get(playSessionId);
        if (!open)
            return Promise.resolve();
        const cleanup = [];
        if (open.transcoding)
            cleanup.push(request(host, 'DELETE', '/Videos/ActiveEncodings', { DeviceId: deviceId,
                PlaySessionId: playSessionId }).then(() => { open.transcoding = false; }));
        if (open.liveStreamId)
            cleanup.push(request(host, 'POST', '/LiveStreams/Close', { LiveStreamId: open.liveStreamId })
                .then(() => { open.liveStreamId = ''; }));
        // Wait for both acknowledgements before the host can start its retry.
        let failure;
        return Promise.all(cleanup.map(task => task.catch(error => { failure = error; }))).then(() => {
            if (failure) throw failure;
            if (sessions.get(playSessionId) === open) sessions.delete(playSessionId);
        });
    }

    return { available, channels, guide, onNow, guideRange, opened, session, close, closeUnused };
}
