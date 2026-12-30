// SPDX-License-Identifier: MPL-2.0
// The provider against a scripted Jellyfin, in Qt's own JS engine
// (sdk/provider-contract-runner). Covers what Spool relies on: paging,
// per-account state, exact editions, stream safety, sign-in results, item
// actions, group commands and websocket translation.

import { createSource, normalizeServer } from '../logic/provider.mjs';
import { translate, connect } from '../logic/events.mjs';
import { deviceProfile } from '../logic/profile.mjs';
import { item } from '../logic/items.mjs';
import { catalogueContracts } from './catalogue.mjs';
import { settingsContracts } from './settings.mjs';
import { remoteContracts } from './remote.mjs';
import { logging } from './host.mjs';
import { downloadContracts } from './downloads.mjs';
import { hardeningContracts } from './hardening.mjs';
import { liveTvContracts } from './livetv.mjs';
import { routeContracts } from './routes.mjs';
const quiet = logging();

let step = 'start';
function check(value, message) {
    if (!value)
        throw new Error('contract: ' + step + ': ' + message);
}
function respond(value, status) {
    return Promise.resolve({ status: status || 200, body: value === undefined ? '' : JSON.stringify(value) });
}
// Operations may throw at once or reject later; Spool treats both alike.
function fails(operation, code) {
    return Promise.resolve().then(operation).then(() => check(false, 'expected ' + code), error => check(error.message === code,
        'expected ' + code + ', got ' + error.message));
}

const device = { id: 'device-1', name: 'Living "Room"', app: 'Spool', version: '1.0', platform: 'test', locale: 'en' };
const never = () => new Promise(() => {});

// A server keyed by "METHOD path", recording every request.
function server(routes) {
    const calls = [];
    const events = [];
    const speedTests = [];
    return {
        calls: calls,
        events: events,
        speedTests: speedTests,
        host: {
            isLogEnabled: quiet.isLogEnabled, log: quiet.log,
            emit: (type, payload) => events.push([type, payload]),
            device: device, delay: never,
            speedTest: options => {
                speedTests.push(options);
                return Promise.resolve({ bitrate: 36000000, parallelRequests: 2 });
            },
            http: (url, options) => {
                const method = (options && options.method) || 'GET';
                const path = url.replace(/^https?:\/\/[^/]+(\/jf)?/, '').split('?')[0];
                calls.push({ method: method, url: url, path: path, options: options,
                    body: options && options.body ? JSON.parse(options.body) : undefined });
                const route = routes[method + ' ' + path];
                if (route === undefined)
                    return respond({}, 404);
                return typeof route === 'function' ? route(calls[calls.length - 1]) : respond(route);
            }
        }
    };
}

function account(user, token, capabilities) {
    const host = { device: device };
    if (capabilities !== undefined)
        host.capabilities = capabilities;
    return createSource({ server: 'https://media.example/jf', userId: user, token: token }, host);
}

function capabilityAvailability() {
    step = 'optional capabilities and legacy artwork';
    const declared = { 'artworkOwners': true, 'speedTest': true,
        'suggestions': true, 'itemActions': true, 'collectionEditing': true,
        'playbackQueueReporting': true, 'playbackPreferences': true, 'settingsStorage': true,
        'remoteTargets': true };
    const legacy = account('ua', 'token');
    const current = account('ua', 'token', declared);
    const wrong = account('ua', 'token', { 'artworkOwners': 2, 'speedTest': '1', 'future.feature': 1 });
    check(Object.keys(legacy.describe().capabilities).length === 0, 'absent declarations disable optional operations');
    check(Object.keys(wrong.describe().capabilities).length === 0, 'non-boolean declarations do not enable features');
    check(current.describe().capabilities.artworkOwners === true
        && current.describe().capabilities.speedTest === true, 'boolean declarations become account offers');
    const raw = { Id: 'episode', Type: 'Episode', SeriesId: 'series', SeriesPrimaryImageTag: 'series-poster',
        AlbumId: 'album', AlbumPrimaryImageTag: 'album-poster', ImageTags: { Primary: 'own-poster' },
        ParentThumbItemId: 'season', ParentThumbImageTag: 'parent-thumb',
        ParentBackdropItemId: 'series', ParentBackdropImageTags: ['parent-backdrop'] };
    const fixture = server({ 'GET /Items': { Items: [raw], TotalRecordCount: 1 },
        'GET /Items/episode': raw });
    return fails(() => legacy.speedTest({}, fixture.host), 'unsupported_capability')
        .then(() => fails(() => wrong.speedTest({}, fixture.host), 'unsupported_capability')).then(() => {
            check(fixture.calls.length === 0 && fixture.speedTests.length === 0,
                'unsupported speed tests fail before HTTP or native probes');
            return Promise.all([legacy.browse({ limit: 5 }, fixture.host), current.browse({ limit: 5 }, fixture.host),
                legacy.details({ itemId: 'episode' }, fixture.host), current.details({ itemId: 'episode' }, fixture.host)]);
        }).then(results => {
            for (const row of [results[0].items[0], results[2].item]) {
                check(!row.thumbTag && !row.backdropTag && !row.thumbItemId && !row.backdropItemId,
                    'legacy pages and details never attach inherited images to the child');
                check(row.posterTag === 'own-poster' && row.seriesPosterTag === 'series-poster'
                    && row.albumPosterTag === 'album-poster', 'own images and baseline poster fallbacks remain');
            }
            for (const row of [results[1].items[0], results[3].item])
                check(row.thumbItemId === 'season' && row.thumbTag === 'parent-thumb'
                    && row.backdropItemId === 'series' && row.backdropTag === 'parent-backdrop',
                    'each source applies its own negotiated artwork options');
        });
}

// Baseline repairs are exercised through provider operations, including the raw
// request body: JSON.parse would itself round the very integers under test.
function baselineRepairs() {
    step = 'playlist occurrences';
    const source = account('ua', 'token-a');
    const playlist = server({ 'GET /Items': { TotalRecordCount: 2, Items: [
        { Id: 'film', PlaylistItemId: 'entry/first', Name: 'Film' },
        { Id: 'film', PlaylistItemId: 0, Name: 'Film' }
    ] } });
    return source.browse({ parentId: 'playlist', limit: 10 }, playlist.host).then(result => {
        check(result.items[0].id === 'film' && result.items[1].id === 'film'
            && result.items[0].entryId === 'entry/first' && result.items[1].entryId === '0',
            'duplicate media rows retain distinct opaque occurrence IDs, including numeric zero');
        step = 'exact wire ticks';
        const wire = server({
            'POST /Items/film/PlaybackInfo': { MediaSources: [{ Id: 'v', SupportsDirectPlay: true }] },
            'POST /Sessions/Playing': {}, 'POST /Sessions/Playing/Progress': {}, 'POST /Sessions/Playing/Stopped': {},
            'POST /UserItems/film/UserData': {},
            'POST /SyncPlay/Seek': {}, 'POST /SyncPlay/SetNewQueue': {},
            'POST /SyncPlay/Buffering': {}, 'POST /SyncPlay/Ready': {}
        });
        const ordinary = '9007199254740993 "quoted" \\ escaped\nline';
        const operations = [
            { path: '/Items/film/PlaybackInfo', field: 'StartTimeTicks',
                call: ticks => source.resolve({ itemId: 'film', positionTicks: ticks, unlimitedLocalNetwork: true }, wire.host) },
            ...['start', 'progress', 'stop'].map(event => ({
                path: { start: '/Sessions/Playing', progress: '/Sessions/Playing/Progress', stop: '/Sessions/Playing/Stopped' }[event],
                field: 'PositionTicks', call: ticks => source.report({ event: event, itemId: 'film',
                    positionTicks: ticks, subtitleStreamIndex: -1, audioStreamIndex: -1, playSessionId: ordinary }, wire.host)
            })),
            { path: '/UserItems/film/UserData', field: 'PlaybackPositionTicks',
                call: ticks => source.progress({ itemId: 'film', positionTicks: ticks }, wire.host) },
            { path: '/SyncPlay/Seek', field: 'PositionTicks',
                call: ticks => source.groupSend({ action: 'seek', positionTicks: ticks }, wire.host) },
            { path: '/SyncPlay/SetNewQueue', field: 'StartPositionTicks',
                call: ticks => source.groupSend({ action: 'setQueue', positionTicks: ticks,
                    itemIds: ['film', 'film'], index: 1 }, wire.host) },
            ...[true, false].map(buffering => ({
                path: '/SyncPlay/' + (buffering ? 'Buffering' : 'Ready'), field: 'PositionTicks',
                call: ticks => source.groupSend({ action: 'buffering', buffering: buffering,
                    positionTicks: ticks, at: 0, entryId: 'entry' }, wire.host)
            }))
        ];
        let sequence = Promise.resolve();
        for (const operation of operations) {
            for (const ticks of ['0', '-1', '9007199254740993', '9223372036854775807', '-9223372036854775808']) {
                sequence = sequence.then(() => operation.call(ticks)).then(() => {
                    const call = wire.calls.filter(entry => entry.path === operation.path).pop();
                    check(call.options.body.indexOf('"' + operation.field + '":' + ticks) >= 0,
                        operation.path + ' emits the exact signed integer number token');
                    if (operation.path.indexOf('/Sessions/Playing') === 0)
                        check(call.body.SubtitleStreamIndex === -1 && call.body.AudioStreamIndex === undefined
                            && call.body.PlaySessionId === ordinary, 'subtitle off and ordinary escaped strings survive');
                });
            }
            for (const ticks of ['', '01', '1.5', '1e3', ' 1', '+1', '9223372036854775808',
                '-9223372036854775809', '1,"injected":true', 9007199254740992, null, {}]) {
                sequence = sequence.then(() => {
                    const before = wire.calls.length;
                    return fails(() => operation.call(ticks), 'invalid_position').then(() =>
                        check(wire.calls.length === before, 'invalid ticks fail before any HTTP, including resolve side requests'));
                });
            }
        }
        return sequence;
    }).then(() => {
        step = 'manual discovery candidates';
        const login = createSource({}, { device: device });
        const candidates = input => login.serverCandidates({ server: input }).servers;
        const equal = (input, expected) => check(JSON.stringify(candidates(input)) === JSON.stringify(expected),
            'candidate order and supplied address components for ' + input);
        for (const name of ['nas', 'nas.local', 'nas.lan', 'nas.home', 'nas.internal', '100.64.0.5', '100.127.255.255'])
            check(normalizeServer(name) === 'http://' + name + ':8096', 'home names try the server port first');
        check(normalizeServer('100.128.0.1') === 'https://100.128.0.1', 'outside carrier NAT stays HTTPS first');
        for (const suffix of ['/web/index.html#!/home.html', '/web/#/home', '/web/', '/web/index.html', '?q=1', '#fragment'])
            check(normalizeServer('https://media.example/base' + suffix) === 'https://media.example/base',
                'browser addresses keep the server prefix');
        check(normalizeServer('fd00::5') === 'http://[fd00::5]:8096', 'bare IPv6 gets brackets');
        let rejected = false;
        try { candidates('https//media.example'); } catch (error) { rejected = error.message === 'invalid_server'; }
        check(rejected, 'a misspelled scheme is not a server');
        equal('media.example/base', ['https://media.example/base', 'http://media.example:8096/base', 'http://media.example/base']);
        equal('media.example:9000/base/', ['https://media.example:9000/base', 'http://media.example:9000/base']);
        equal('192.168.1.8/base', ['http://192.168.1.8:8096/base', 'https://192.168.1.8/base', 'http://192.168.1.8/base']);
        equal('localhost:9000', ['http://localhost:9000', 'https://localhost:9000']);
        equal('[::1]/jf', ['http://[::1]:8096/jf', 'https://[::1]/jf', 'http://[::1]/jf']);
        equal('https://192.168.1.8:9000/base/', ['https://192.168.1.8:9000/base']);
        equal('http://media.example/base', ['http://media.example/base']);
        let invalid = Promise.resolve();
        for (const input of ['', 'ftp://media.example', 'https://user:pass@media.example', 'media.example:0', 'media.example:65536', 'media.example\\evil',
            'bad host', 'http://999.1.1.1', 'http://[:::1]', 'https://%65vil.example']) {
            invalid = invalid.then(() => fails(() => login.serverCandidates({ server: input }), 'invalid_server'));
        }
        return invalid.then(() => login.discover({}, {
            discover: () => Promise.resolve([
                { address: '192.168.1.8', text: JSON.stringify({ Id: 'literal', Address: 'https://10.0.0.9:9443/jf' }) },
                { address: '192.168.1.8', text: JSON.stringify({ Id: 'dns', Address: 'https://media.example:9443/jf' }) },
                { address: 'fd00::8', text: JSON.stringify({ Id: 'ipv6', Address: 'http://[fd00::9]:8096/base' }) },
                { address: '192.168.1.8', text: JSON.stringify({ Id: 'bad', Address: 'http://user@host' }) }
            ])
        })).then(result => {
            check(result.servers.length === 3, 'invalid announcement addresses are ignored');
            check(result.servers.find(entry => entry.id === 'literal').address === 'https://192.168.1.8:9443/jf',
                'UDP sender replaces a literal host without losing TLS, port or base path');
            check(result.servers.find(entry => entry.id === 'dns').address === 'https://media.example:9443/jf',
                'UDP sender does not override a DNS reverse proxy');
            check(result.servers.find(entry => entry.id === 'ipv6').address === 'http://[fd00::8]:8096/base',
                'IPv6 sender is correctly bracketed');
        });
    }).then(() => {
        step = 'Quick Connect availability';
        const login = createSource({}, { device: device });
        let sequence = Promise.resolve();
        for (const availability of [true, false, 'true', undefined, 'failure']) {
            const routes = {
                'GET /System/Info/Public': { Id: 'server-id', ServerName: 'Home' },
                'GET /Users/Public': [{ Id: 'u1', Name: 'Ann' }],
                'POST /Users/AuthenticateByName': { AccessToken: 'new-token', ServerId: 'server-id', User: { Id: 'u1' } }
            };
            if (availability !== undefined)
                routes['GET /QuickConnect/Enabled'] = availability === 'failure' ? () => respond({}, 503) : availability;
            const setup = server(routes);
            sequence = sequence.then(() => login.probe({ server: 'https://media.example/jf' }, setup.host)).then(info => {
                check(info.quickConnectEnabled === (availability === true), 'only affirmative availability enables code login');
                check(info.quickConnectAvailable === (typeof availability === 'boolean'),
                    'failed, malformed or unsupported availability is retryable');
                check(info.users[0].id === 'u1', 'availability failures do not hide password users');
                return login.authenticate({ server: info.server, username: 'Ann', password: 'right' }, setup.host);
            }).then(account => check(!account.configuration
                && setup.events.find(event => event[0] === 'configuration')[1].token === 'new-token',
                'password sign-in persists its private session without returning it to QML'));
        }
        return sequence;
    });
}

function metadataContracts() {
    step = 'selected playback demand metadata';
    const selected = { Id: 'selected', SupportsDirectPlay: true, Bitrate: 8000000,
        Size: '9007199254740993', RunTimeTicks: '72000000000',
        MediaStreams: [{ Type: 'Video', Width: 1920, Height: 1080 }] };
    const fixture = server({
        'POST /Items/film/PlaybackInfo': () => respond({ MediaSources: [
            { Id: 'other', SupportsDirectPlay: true, Size: 123, RunTimeTicks: 456 }, selected] }),
        'GET /Items/film': { Id: 'film', Size: 999, RunTimeTicks: 888 }
    });
    const source = account('ua', 'token');
    const resolve = (maxHeight = 0) => source.resolve({ itemId: 'film', variantId: 'selected', positionTicks: '0', maxHeight,
        videoPreviews: false, unlimitedLocalNetwork: true }, fixture.host);
    return resolve().then(result => {
        check(result.source.bitrate === 8000000 && result.source.width === 1920 && result.source.height === 1080
            && result.source.sizeBytes === '9007199254740993' && result.source.runtimeTicks === '72000000000',
            'original metadata comes from the selected PlaybackInfo edition without losing precision');
        check(result.delivery.bitrate === 8000000 && result.delivery.sizeBytes === '9007199254740993'
            && result.delivery.runtimeTicks === '72000000000', 'direct playback describes the selected original');
        selected.SupportsDirectPlay = false;
        selected.SupportsDirectStream = true;
        selected.DirectStreamUrl = '/Videos/film/stream?VideoCodec=copy&TranscodeReasons=ContainerNotSupported';
        return resolve();
    }).then(result => {
        check(result.playMethod === 'DirectStream' && result.delivery === undefined
            && result.source.sizeBytes === '9007199254740993', 'remux retains source demand but not original delivery bytes');
        check(String(result.conversionReasons) === 'container', 'a remux can have a reason');
        selected.SupportsDirectStream = false;
        selected.TranscodingUrl = '/Videos/film/master.m3u8?VideoCodec=h264';
        return resolve();
    }).then(result => {
        check(result.playMethod === 'Transcode' && result.delivery === undefined
            && result.source.bitrate === 8000000, 'transcoding does not claim original bitrate as actual output');
        check(result.conversionReasons === undefined, 'no reason supplied');
        selected.TranscodingUrl += '&transcodereasons=AudioCodecNotSupported%2CVideoResolutionNotSupported,AudioProfileNotSupported';
        return resolve();
    }).then(result => {
        check(String(result.conversionReasons) === 'audioCodec,resolution', 'distinct reasons in server order');
        return resolve(720);
    }).then(result => {
        check(String(result.conversionReasons) === 'resolution,audioCodec', 'chosen limit before codec');
        selected.TranscodingUrl += ',UnknownReason,constructor';
        return resolve();
    }).then(result => {
        check(String(result.conversionReasons) === 'audioCodec,resolution,other', 'never return raw server text');
        selected.SupportsDirectPlay = true;
        delete selected.Bitrate;
        delete selected.Size;
        delete selected.RunTimeTicks;
        delete selected.MediaStreams;
        return resolve();
    }).then(result => {
        check(result.source === undefined && result.delivery === undefined, 'missing metadata does not borrow catalogue or another edition');
        let sequence = Promise.resolve();
        for (const invalid of [null, true, 0, -1, 1.5, 9007199254740992, '', '+1', '-1', '1.5', '9223372036854775808']) {
            sequence = sequence.then(() => {
                selected.Size = invalid;
                selected.RunTimeTicks = invalid;
                selected.Bitrate = -1;
                selected.MediaStreams = [{ Type: 'Video', Width: 1.5, Height: -1 }];
                return resolve();
            }).then(result => check(result.source === undefined && result.delivery === undefined,
                'invalid optional metadata is omitted without breaking playback'));
        }
        return sequence.then(() => {
            selected.Bitrate = 8000000;
            selected.Size = '000000000000000000009007199254740993';
            selected.RunTimeTicks = '0000000000000000000072000000000';
            return [
                [2147483647, 2147483647, 2147483647, 2147483647],
                [2147483648, Number.MAX_VALUE, 0, 0]
            ].reduce((pending, [width, height, expectedWidth, expectedHeight]) => pending.then(() => {
                selected.MediaStreams = [{ Type: 'Video', Width: width, Height: height }];
                return resolve().then(result => {
                    check(result.source.sizeBytes === '9007199254740993' && result.source.runtimeTicks === '72000000000'
                        && result.delivery.sizeBytes === '9007199254740993' && result.delivery.runtimeTicks === '72000000000',
                        'padded decimal counts are canonicalized before host admission');
                    check(result.playMethod === 'DirectPlay' && result.source.width === expectedWidth
                        && result.source.height === expectedHeight, 'dimension overflow stays unknown without failing playback');
                });
            }), Promise.resolve());
        });
    });
}

function previewContracts() {
    step = 'per-playback sprite sheet descriptors';
    const tile = { Width: 320, Height: 180, TileWidth: 4, TileHeight: 3, ThumbnailCount: 25, Interval: 1000 };
    const variants = ['selected /+?', 'other', 'missing'];
    let metadata = { Id: 'film', Trickplay: {
        'selected /+?': { invalid: Object.assign({}, tile, { Interval: 0 }),
            medium: Object.assign({}, tile, { Width: 384 }),
            small: Object.assign({}, tile, { Width: 256, Height: 144 }), large: Object.assign({}, tile, { Width: 640 }) },
        other: { 320: tile }
    } };
    const fixture = server({
        'POST /Items/film/PlaybackInfo': { MediaSources: variants.map(Id => ({ Id: Id, SupportsDirectPlay: true })) },
        'GET /Items/film': () => metadata ? respond(metadata) : respond({}, 404)
    });
    const source = account('ua', 'preview-token');
    const resolve = variantId => source.resolve({ itemId: 'film', variantId: variantId, positionTicks: '0',
        videoPreviews: true }, fixture.host);
    return resolve(variants[0]).then(result => {
        const preview = result.trickplay;
        check(preview.width === 256 && preview.height === 144 && preview.columns === 4 && preview.rows === 3
            && preview.count === 25 && preview.intervalMs === 1000, 'nearest valid tile geometry is selected');
        check(preview.urlTemplate === 'https://media.example/jf/Videos/film/Trickplay/256/{index}.jpg?MediaSourceId=selected%20%2F%2B%3F',
            'the sheet template escapes and binds the selected media source');
        check(preview.headers.Authorization === result.headers.Authorization && preview.urlTemplate.indexOf('preview-token') < 0,
            'sheets use account-scoped playback authorization without URL credentials');
        return resolve('missing');
    }).then(result => {
        check(result.trickplay === undefined && result.playMethod === 'DirectPlay',
            'an absent selected map never borrows another edition and does not fail playback');
        metadata = null;
        return resolve('other');
    }).then(result => {
        check(result.trickplay === undefined && result.playMethod === 'DirectPlay',
            'unavailable preview metadata does not fail playback');
        const before = fixture.calls.length;
        return source.resolve({ itemId: 'film', variantId: 'other', positionTicks: '0', videoPreviews: false },
            fixture.host).then(result => {
            const calls = fixture.calls.slice(before);
            check(result.trickplay === undefined && !calls.some(call => call.path === '/Items/film'),
                'disabled previews skip preview-only metadata without skipping playback');
            metadata = { Id: 'film', MediaSources: [{ Id: 'other' }] };
            return source.details({ itemId: 'film', videoPreviews: false }, fixture.host);
        }).then(() => {
            const url = fixture.calls[fixture.calls.length - 1].url;
            check(url.indexOf('Trickplay') < 0 && url.indexOf('MediaSources') >= 0,
                'disabled details retain media sources but omit preview-only fields');
        });
    });
}

function containerWatchedContracts() {
    step = 'container watched state and unplayed counts';
    const partial = item({ Id: 's1', Type: 'Series', ChildCount: 3, RecursiveItemCount: 40,
        UserData: { Played: false, UnplayedItemCount: 12 } });
    check(!partial.played && partial.unplayedCount === 12 && partial.childCount === 3,
        'series exposes remaining episode count without altering childCount');
    const done = item({ Id: 's2', Type: 'Series', ChildCount: 3, RecursiveItemCount: 40,
        UserData: { Played: true, UnplayedItemCount: 0 } });
    check(done.played && done.unplayedCount === 0, 'fully watched series keeps tick and zero unplayedCount');
    for (const type of ['Season', 'BoxSet']) {
        const box = item({ Id: 'b-' + type, Type: type, RecursiveItemCount: 8,
            UserData: { Played: false, UnplayedItemCount: 3 } });
        check(!box.played && box.unplayedCount === 3, type + ' reports unplayedCount when countable');
    }
    for (const type of ['Series', 'Season', 'BoxSet', 'Playlist']) {
        const empty = item({ Id: 'e-' + type, Type: type, ChildCount: 1, RecursiveItemCount: 0,
            UserData: { Played: true, UnplayedItemCount: 0 } });
        check(!empty.played && empty.unplayedCount === undefined,
            'empty ' + type + ' clears false played mark and omits unplayedCount');
        const missing = item({ Id: 'm-' + type, Type: type, UserData: { Played: true, UnplayedItemCount: 0 } });
        check(!missing.played && missing.unplayedCount === undefined,
            type + ' without RecursiveItemCount clears false played mark and omits unplayedCount');
    }
    for (const bad of [undefined, null, -1, 1.5, '3', true]) {
        const unknown = item({ Id: 'u1', Type: 'Series', RecursiveItemCount: 10,
            UserData: { Played: true, UnplayedItemCount: bad } });
        check(unknown.played && unknown.unplayedCount === undefined,
            'malformed or missing UnplayedItemCount is omitted while valid played survives');
    }
    for (const type of ['Movie', 'Episode']) {
        const leaf = item({ Id: 'l-' + type, Type: type, UserData: { Played: true, UnplayedItemCount: 0,
            LastPlayedDate: '2026-01-01T12:00:00.1234567Z' } });
        check(leaf.played && leaf.unplayedCount === undefined && leaf.datePlayed === '2026-01-01T12:00:00.1234567Z',
            type + ' keeps played flag, datePlayed and never emits unplayedCount');
    }
    check(item({ Id: 'd1', Type: 'Movie', UserData: { LastPlayedDate: 42 } }).datePlayed === ''
        && item({ Id: 'd2', Type: 'Movie' }).datePlayed === '',
        'missing or non-string LastPlayedDate maps to empty datePlayed');
}

function watchStateContracts() {
    step = 'watch state legacy compatibility and restart transitions';
    const source = account('ua', 'token');
    const fixture = server({
        'POST /Sessions/Playing': {},
        'POST /Sessions/Playing/Progress': {},
        'POST /Sessions/Playing/Stopped': {},
        'DELETE /Videos/ActiveEncodings': {}
    });
    const base = { itemId: 'film', variantId: 'v1', playSessionId: 'old-session', playMethod: 'Transcode',
        positionTicks: '1000', paused: false, muted: false, volume: 80, rate: 1,
        audioStreamIndex: 1, subtitleStreamIndex: -1 };
    const legacyExpected = JSON.stringify({
        ItemId: 'film', MediaSourceId: 'v1', PlaySessionId: 'old-session', PositionTicks: 1000,
        IsPaused: false, IsMuted: false, VolumeLevel: 80, PlaybackRate: 1, PlayMethod: 'Transcode',
        AudioStreamIndex: 1, SubtitleStreamIndex: -1, CanSeek: true, Failed: false
    });
    return source.report(Object.assign({ event: 'start' }, base), fixture.host)
        .then(() => source.report(Object.assign({ event: 'progress' }, base), fixture.host))
        .then(() => source.report(Object.assign({ event: 'stop' }, base), fixture.host))
        .then(() => {
            check(fixture.calls.map(c => c.method + ' ' + c.path).join('|')
                === 'POST /Sessions/Playing|POST /Sessions/Playing/Progress|POST /Sessions/Playing/Stopped',
                'older host without optional report fields uses baseline endpoints');
            for (const call of fixture.calls)
                check(call.options.body === legacyExpected, 'older host report body stays byte-for-byte identical');
            fixture.calls.length = 0;
            return source.report(Object.assign({ event: 'stop', transition: 'restart' }, base), fixture.host);
        }).then(() => source.report(Object.assign({ event: 'start', transition: 'restart' }, base,
            { playSessionId: 'new-session', playMethod: 'DirectPlay' }), fixture.host))
        .then(() => {
            check(!fixture.calls.some(c => c.path === '/Sessions/Playing/Stopped' || c.path === '/Sessions/Playing'),
                'quality restart makes no stopped or playing call');
            const kill = fixture.calls.find(c => c.method === 'DELETE' && c.path === '/Videos/ActiveEncodings');
            check(kill && kill.url.includes('PlaySessionId=old-session') && kill.url.includes('DeviceId=device-1'),
                'quality restart still ends the old transcode on the server');
            const resumed = fixture.calls.find(c => c.method === 'POST' && c.path === '/Sessions/Playing/Progress');
            check(resumed && resumed.body.PlaySessionId === 'new-session' && resumed.body.PlayMethod === 'DirectPlay',
                'quality restart updates the active session via progress');
            fixture.calls.length = 0;
            return source.report(Object.assign({ event: 'stop', transition: 'restart' }, base,
                { playMethod: 'DirectPlay' }), fixture.host);
        }).then(() => {
            check(fixture.calls.length === 0, 'direct-play restart stop needs neither Stopped nor ActiveEncodings');
            return source.report(Object.assign({ event: 'stop', transition: 'unknown' }, base), fixture.host);
        }).then(() => {
            check(fixture.calls.length === 1 && fixture.calls[0].path === '/Sessions/Playing/Stopped',
                'unknown transition words behave as absent');
            fixture.calls.length = 0;
            return source.report(Object.assign({ event: 'stop', transition: 'advance' }, base), fixture.host);
        }).then(() => {
            check(fixture.calls[0].path === '/Sessions/Playing/Stopped'
                && fixture.calls[0].body.NextMediaType === 'Video',
                'advance stop without queue sends NextMediaType Video');
            const queued = account('ua', 'token', { playbackQueueReporting: true });
            const queue = { revision: 'r1', items: [
                { itemId: 'film', mediaType: 'video', entryId: 'e0' },
                { itemId: 'song', mediaType: 'audio', entryId: 'e1' }
            ] };
            fixture.calls.length = 0;
            return queued.report(Object.assign({ event: 'start', queue: queue, queueIndex: 0 }, base), fixture.host)
                .then(() => queued.report(Object.assign({ event: 'stop', transition: 'advance' }, base), fixture.host))
                .then(() => check(fixture.calls[1].path === '/Sessions/Playing/Stopped'
                    && fixture.calls[1].body.NextMediaType === 'Audio',
                    'advance stop derives NextMediaType from the next queue item'))
                .then(() => {
                    const nextFixture = server({
                        'GET /System/Info/Public': { Version: '10.10.0' },
                        'GET /Shows/NextUp': { Items: [], TotalRecordCount: 0 }
                    });
                    const expectedCutoff = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
                    return source.nextUp({ limit: 10 }, nextFixture.host).then(() => {
                        const call = nextFixture.calls.find(c => c.path === '/Shows/NextUp');
                        check(call && call.url.includes('EnableResumable=false')
                            && call.url.includes('NextUpDateCutoff=' + expectedCutoff),
                            'nextUp excludes resumable episodes and applies the 365-day cutoff');
                    });
                });
        });
}

function recoveredPlay() {
    const end = Date.UTC(2025, 0, 1, 12);
    // A fresh source cannot remember a start after a restart or a lost reply.
    function finish(type, ticks, secondsAgo, dated) {
        const raw = { Type: type, RunTimeTicks: ticks,
            UserData: { LastPlayedDate: new Date(end - secondsAgo * 1000).toISOString() } };
        const fixture = server({
            'GET /Items/song': () => Promise.resolve({ status: 200, headers: { date: new Date(end).toUTCString() },
                receivedAt: end, body: JSON.stringify(raw) }),
            'POST /UserPlayedItems/song': {}
        });
        return account('ua', 't').played({ itemId: 'song', value: true, deviceAt: end }, fixture.host).then(() => {
            const marks = fixture.calls.filter(call => call.method === 'POST');
            check(marks.length === 1 && marks[0].url.includes('DatePlayed=') === dated,
                'count only starts outside the playback window for ' + type + ' at ' + secondsAgo + ' seconds');
        });
    }
    return finish('Audio', 1000000000, 110, false)
        .then(() => finish('Audio', 1000000000, 111, true))
        .then(() => finish('Audio', 0, 660, false))
        .then(() => finish('Audio', undefined, 661, true))
        .then(() => finish('Movie', undefined, 15840, false))
        .then(() => finish('Movie', undefined, 15841, true));
}

function datedPlay() {
    const started = account('ua', 't');
    let offline = false;
    const online = server({
        'POST /Sessions/Playing': () => respond({}, offline ? 503 : 200),
        'POST /Sessions/Playing/Stopped': () => respond({}, 503),
        'POST /UserPlayedItems/song': {},
        'POST /UserPlayedItems/film': {},
        'POST /UserPlayedItems/episode': {}
    });
    const report = (itemId, event) => started.report({ itemId, event, positionTicks: '0' }, online.host);
    const complete = itemId => started.played({ itemId, value: true, deviceAt: Date.now() }, online.host);
    return report('film', 'start').then(() => complete('film'))
        .then(() => report('episode', 'start'))
        .then(() => fails(() => report('episode', 'stop'), 'http_503'))
        .then(() => complete('episode'))
        .then(() => check(online.calls.filter(c => c.path.includes('PlayedItems') && !c.url.includes('DatePlayed')).length === 2,
            'accepted starts count once even if the connection breaks before stop'))
        // A later download can finish without any start report.
        .then(() => report('song', 'start'))
        .then(() => complete('song'))
        .then(() => offlinePlay(started))
        // An unfinished start must also expire if the next start fails.
        .then(() => report('song', 'start'))
        .then(() => { offline = true; })
        .then(() => fails(() => report('song', 'start'), 'http_503'))
        .then(() => offlinePlay(started));
}

function offlinePlay(source) {
    let last;
    const fixture = server({
        'GET /Items/song': () => Promise.resolve({ status: 200, headers: { date: 'Wed, 01 Jan 2025 12:00:00 GMT' },
            receivedAt: Date.UTC(2025, 0, 1, 13), body: JSON.stringify({ Id: 'song', UserData: { LastPlayedDate: last } }) }),
        'POST /UserPlayedItems/song': () => {
            last = '2025-01-01T11:30:00.0000000Z';
            return respond({});
        }
    });
    const finish = () => source.played({ itemId: 'song', value: true, deviceAt: Date.UTC(2025, 0, 1, 12, 30) }, fixture.host);
    return finish().then(finish).then(() => {
        const marks = fixture.calls.filter(call => call.method === 'POST');
        check(marks.length === 1, 'retrying an acknowledged finish does not increment twice');
        check(marks[0].url.includes('DatePlayed=20250101113000'), 'use server clock and original offline finish time');
    });
}

function artistBrowse() {
    const source = account('ua', 't');
    const fixture = server({ 'GET /Items': call => {
        check(!/ParentId=/.test(call.url) && /Recursive=true/.test(call.url), 'search across library folders');
        if (/AlbumArtistIds=guest/.test(call.url) && /IncludeItemTypes=MusicAlbum/.test(call.url))
            return respond({ Items: [], TotalRecordCount: 0 });
        check(/[?&]ArtistIds=guest/.test(call.url) && /IncludeItemTypes=Audio/.test(call.url)
            && decodeURIComponent(call.url).includes('SortBy=Album,ParentIndexNumber,IndexNumber,SortName'),
            'loose songs in album, disc and track order');
        return respond({ Items: [{ Id: /StartIndex=0/.test(call.url) ? 'one' : 'two' }], TotalRecordCount: 2 });
    } });
    const browse = cursor => source.browse({ parentId: 'guest', parentType: 'MusicArtist', limit: 1, cursor: cursor }, fixture.host);
    return browse().then(first => {
        check(first.items[0].id === 'one' && !first.exhausted, 'a guest without albums still has songs');
        return browse(first.cursor);
    }).then(last => {
        check(last.items[0].id === 'two' && last.exhausted, 'continue inside songs');
        const mixed = server({ 'GET /Items': call => respond({ TotalRecordCount: 1,
            Items: [{ Id: /AlbumArtistIds=/.test(call.url) ? 'album' : 'song' }] }) });
        const args = { parentId: 'artist', parentType: 'MusicArtist', limit: 1 };
        return source.browse(args, mixed.host).then(page => {
            check(page.items[0].id === 'album' && !page.exhausted, 'albums come first');
            return source.browse(Object.assign({ cursor: page.cursor }, args), mixed.host);
        }).then(page => check(page.items[0].id === 'song' && page.exhausted
            && mixed.calls[1].url.includes('ContributingArtistIds=artist'), 'only contributing songs follow the last album'));
    });
}

function audioConversion() {
    const source = account('ua', 't');
    const resolve = path => {
        const fixture = server({ 'POST /Items/song/PlaybackInfo': call => {
            const profile = call.body.DeviceProfile;
            const audio = profile.TranscodingProfiles.filter(row => row.Type === 'Audio');
            check(audio[0].Protocol === 'hls' && audio[0].Container === 'ts' && audio[0].AudioCodec === 'aac'
                && audio[1].Protocol === 'http' && audio[1].AudioCodec === 'mp3'
                && profile.MusicStreamingTranscodingBitrate <= 128000, 'prefer capped audio HLS with MP3 fallback');
            return respond({ MediaSources: [{ Id: 'song', Bitrate: 900000, SupportsDirectPlay: true,
                RunTimeTicks: '2400000000', MediaStreams: [{ Type: 'Audio', Index: 0 }],
                TranscodingUrl: '/Audio/song/' + path + '&StartTimeTicks=1200000000' }] });
        } });
        return source.resolve({ itemId: 'song', itemType: 'Audio', positionTicks: '1200000000', maxBitrate: 128000 }, fixture.host);
    };
    return resolve('master.m3u8?AudioCodec=aac').then(result => {
        check(result.playMethod === 'Transcode' && result.url.includes('/Audio/song/master.m3u8')
            && !result.url.includes('1200000000') && !Number(result.timelineOriginTicks)
            && Number(result.source.runtimeTicks) === 2400000000, 'seek within the full HLS timeline');
        return resolve('stream.mp3?AudioCodec=mp3');
    }).then(result => check(result.playMethod === 'Transcode' && result.url.includes('/Audio/song/stream.mp3')
        && result.url.includes('StartTimeTicks=1200000000') && result.timelineOriginTicks === '1200000000',
        'progressive audio starts at the negotiated position'));
}


function playlistBrowse() {
    const source = account('ua', 't');
    const fixture = server({ 'GET /Playlists/list/Items': { TotalRecordCount: 5, Items: [
        { Id: 'z', PlaylistItemId: 'first' }, { Id: 'a', PlaylistItemId: 'middle' }, { Id: 'z', PlaylistItemId: 'last' }
    ] } });
    return source.browse({ parentId: 'list', parentType: 'Playlist', offset: 1, limit: 3 }, fixture.host).then(page => {
        const url = fixture.calls[fixture.calls.length - 1].url;
        check(page.items.map(row => row.id).join() === 'z,a,z' && page.items.map(row => row.entryId).join() === 'first,middle,last'
            && page.seekable && page.cursor === '4' && /StartIndex=1/.test(url) && /Limit=3/.test(url)
            && !/SortBy|SortOrder|ParentId/.test(url), 'playlist order, duplicates and paging');
    });
}

// Every version of a film is an item with marks of its own.
function versionMarks() {
    const source = account('ua', 't');
    const mark = end => ({ Items: [{ Type: 'Intro', StartTicks: 0, EndTicks: end }] });
    const fixture = server({ 'GET /MediaSegments/film': mark(100), 'GET /MediaSegments/longer': mark(900),
        'GET /MediaSegments/bare': { Items: [] },
        'POST /Items/film/PlaybackInfo': call => respond({ PlaySessionId: 's', MediaSources: [
            { Id: call.body.MediaSourceId || 'film', SupportsDirectPlay: true, Container: 'mkv', MediaStreams: [] }] }) });
    const resolve = variantId => source.resolve({ itemId: 'film', variantId: variantId, positionTicks: '0' }, fixture.host);
    return resolve().then(result => {
        check(result.segments[0].endTicks === '100' && result.segmentsVariantId === 'film', 'marks of the main version');
        return resolve('longer');
    }).then(result => {
        check(result.segments[0].endTicks === '900' && result.segmentsVariantId === 'longer', 'marks of the version that plays');
        return resolve('bare');
    }).then(result => check(result.segments[0].endTicks === '100' && !result.segmentsVariantId,
        'without its own the film\'s, not named as its own'));
}

// A collection comes in the order its server keeps it in.
function collectionOrder() {
    const source = account('ua', 't');
    const fixture = server({ 'GET /Items': { TotalRecordCount: 1, Items: [{ Id: 'z' }] } });
    const asked = args => source.browse(Object.assign({ parentId: 'box', recursive: false, limit: 3 }, args), fixture.host)
        .then(() => fixture.calls[fixture.calls.length - 1].url);
    return asked({ parentType: 'BoxSet' }).then(url => {
        check(url.includes('ParentId=box') && !/SortBy|SortOrder/.test(url), 'a collection keeps the order of the server');
        return asked({ parentType: 'BoxSet', sortBy: 'PremiereDate', sortOrder: 'Descending' });
    }).then(url => {
        check(url.includes('SortBy=PremiereDate') && url.includes('SortOrder=Descending'), 'an order asked for wins');
        return asked({});
    }).then(url => check(url.includes('SortBy=SortName'), 'every other listing is sorted by name'));
}

// Random: the server draws anew for every request, the listing must not.
function randomOrder() {
    const library = Array.from({ length: 2350 }, (value, index) => ({ Id: 'film-' + index, Name: 'Film ' + index }));
    const fixture = server({ 'GET /Items': call => {
        const values = {};
        for (const pair of call.url.split('?')[1].split('&'))
            values[pair.split('=')[0]] = decodeURIComponent(pair.split('=')[1]);
        const found = values.Ids ? library.filter(row => values.Ids.split(',').includes(row.Id)) : library.slice();
        if (values.SortBy === 'Random')
            found.sort(() => Math.random() - 0.5);
        const at = Number(values.StartIndex);
        return respond({ TotalRecordCount: found.length, Items: found.slice(at, at + Number(values.Limit)) });
    } });
    const source = createSource({ server: 'https://media.example/jf', userId: 'ua', token: 't' }, fixture.host);
    const browse = args => source.browse(Object.assign({ parentId: 'movies', collectionType: 'movies', sortBy: 'Random',
        limit: 100 }, args), fixture.host);
    const ids = page => page.items.map(row => row.id);
    const all = (seed, cursor, found = []) => browse({ seed: seed, cursor: cursor }).then(page => {
        check(page.seed === seed && page.seekable === Boolean(seed) && page.total === 2350,
            'rows can be asked for by number only in an order that was named');
        const next = found.concat(ids(page));
        return page.exhausted ? next : all(seed, page.cursor, next);
    });
    let one;
    return all('one').then(found => {
        one = found;
        check(found.length === 2350 && new Set(found).size === 2350, 'every title comes once');
        check(found.slice(0, 100).some(key => Number(key.slice(5)) > 1000), 'in an order of the whole library');
        const before = fixture.calls.length;
        return browse({ seed: 'one', offset: 1200 }).then(page => {
            check(ids(page).join() === one.slice(1200, 1300).join() && fixture.calls.length === before + 1,
                'a jump lands in the same order and asks for nothing but its rows');
        });
    }).then(() => all('two')).then(found => {
        check(new Set(found).size === 2350 && found.join() !== one.join(), 'the next visit has an order of its own');
        return all(undefined);
    }).then(found => {
        check(new Set(found).size === 2350, 'a Spool that names no order sees every title once, too');
        return fails(() => browse({ cursor: '100' }), 'invalid_cursor');
    });
}

export function run() {
    step = 'inherited artwork owners';
    const inherited = { Id: 'episode', Type: 'Episode', SeriesId: 'series',
        ParentBackdropItemId: 'series', ParentBackdropImageTags: ['series-backdrop'],
        ParentThumbItemId: 'season', ParentThumbImageTag: 'season-thumb' };
    const inheritedImages = item(inherited, { artworkOwners: true });
    check(inheritedImages.backdropItemId === 'series' && inheritedImages.backdropTag === 'series-backdrop'
        && inheritedImages.thumbItemId === 'season' && inheritedImages.thumbTag === 'season-thumb',
        'inherited thumbnail and backdrop keep their distinct owners');
    const ownImages = item(Object.assign({}, inherited, { ImageTags: { Thumb: 'own-thumb' },
        BackdropImageTags: ['own-backdrop'] }), { artworkOwners: true });
    check(!ownImages.thumbItemId && !ownImages.backdropItemId && ownImages.thumbTag === 'own-thumb'
        && ownImages.backdropTag === 'own-backdrop', 'own images never inherit a parent owner');
    const ownerless = item({ Id: 'episode', ParentThumbImageTag: 'unknown',
        ParentBackdropImageTags: ['unknown'] }, { artworkOwners: true });
    check(!ownerless.thumbTag && !ownerless.backdropTag, 'unknown parent ownership cannot create a child image URL');
    step = 'multi-episode files';
    check(item({ Id: 'double', Type: 'Episode', IndexNumber: 1, IndexNumberEnd: 2 }).episodeEnd === 2,
        'a file spanning episodes 1-2 carries its ending episode');
    for (const raw of [{ IndexNumber: 3, IndexNumberEnd: 3 }, { IndexNumber: 3, IndexNumberEnd: 2 }, { IndexNumberEnd: 4 }])
        check(item(Object.assign({ Id: 'single', Type: 'Episode' }, raw)).episodeEnd === undefined,
            'an ending number that does not extend a known start is dropped');
    step = 'server address';
    check(normalizeServer('https://jf.example/base/') === 'https://jf.example/base', 'trailing slashes go');
    check(normalizeServer('http://jf.local:9000') === 'http://jf.local:9000', 'an explicit port stays');
    step = 'quality profile';
    const restricted = deviceProfile({ maxBitrate: 500000, maxHeight: 720,
        preferredMaxHeight: 2160, restrictVideoCodecs: true, videoCodecs: ['mpeg2video'] }, false);
    check(restricted.MaxStreamingBitrate === 500000 && restricted.MaxStaticBitrate === 500000,
        'an explicit low bitrate ceiling is not raised');
    check(!restricted.TranscodingProfiles.some(row => row.Type === 'Video'),
        'an output codec outside the device allowlist is never invented');
    check(restricted.CodecProfiles[0].Conditions[0].Value === '720'
        && restricted.CodecProfiles[0].Conditions[0].IsRequired,
        'the player height override remains mandatory');

    const a = account('ua', 'token-a');
    const b = account('ub', 'token-b');

    const film = { Id: 'film', Name: 'Film', Type: 'Movie', ProductionYear: 2020, RunTimeTicks: 72000000000,
        ProviderIds: { Imdb: 'tt1' }, UserData: { IsFavorite: true, PlaybackPositionTicks: 500 },
        ParentIndexNumber: 0, MediaSources: [
            { Id: 'extended', Name: 'Extended', Path: '/srv/private/Film (Extended).mkv', Size: 9007199254740993,
                Container: 'mkv', MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'hevc', Height: 2160 }] },
            { Id: 'theatrical', Name: 'Theatrical', Path: 'D:\\media\\Film.mp4', Container: 'mp4' }] };
    const jf = server({
        'GET /Items': call => respond(/[?&]StartIndex=2(?:&|$)/.test(call.url)
            ? { TotalRecordCount: 4, Items: [{}] }
            : { TotalRecordCount: 3, Items: /[?&]StartIndex=1(?:&|$)/.test(call.url) ? [] : [film] }),
        'GET /Users/ua': { Policy: { EnableContentDeletion: true } },
        'GET /Items/list-1': { Id: 'list-1', Type: 'Playlist', CanEditItems: true },
        'GET /Playlists/list-1/Users/ua': { CanEdit: true },
        'GET /Items/Latest': [film, { Id: 'show', Name: 'Show', Type: 'Series' }],
        'GET /Items/film': film,
        'GET /UserViews': { Items: [{ Id: 'movies', Name: 'Movies', CollectionType: 'movies',
            ImageTags: { Primary: 'p' } }] },
        'POST /Items/film/PlaybackInfo': call => respond({ PlaySessionId: 'session', MediaSources: [
            { Id: 'theatrical', SupportsDirectPlay: true, Container: 'mp4',
                MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }] },
            { Id: 'extended', SupportsDirectPlay: call.body.MediaSourceId !== 'extended',
                SupportsDirectStream: false, Container: 'mkv',
                TranscodingUrl: call.body.EnableDirectPlay ? '/videos/film/master.m3u8?x=1'
                                                         : 'https://elsewhere.example/steal.m3u8' }] }),
        'GET /MediaSegments/film': { Items: [{ Type: 'Intro', StartTicks: 0, EndTicks: 100 }, { Type: 'Unknown' }] },
        'POST /Playlists': {},
        'POST /Playlists/list-1/Items': {},
        'DELETE /Items/film': {},
        'POST /SyncPlay/Seek': {},
        'POST /SyncPlay/SetRepeatMode': {},
        'POST /SyncPlay/SetShuffleMode': {},
        'POST /SyncPlay/SetIgnoreWait': {},
        'GET /GetUtcTime': { RequestReceptionTime: '2026-01-01T00:00:00.0000000Z',
            ResponseTransmissionTime: '2026-01-01T00:00:00.0010000Z' },
        'POST /Sessions/Playing': {}
    });

    step = 'browse';
    const probe = createSource({}, { device: device });
    let probes = 0;
    const redirectHost = {
        log: () => {}, isLogEnabled: () => false,
        http: () => {
            ++probes;
            return Promise.resolve({ status: 302, location: 'https://other.example/' });
        }
    };
    return fails(() => probe.probe({ server: 'https://media.example' }, redirectHost), 'http_302').then(() =>
        probe.probe({ server: 'https://media.example', reportRedirect: true }, redirectHost)
    ).then(result => check(result.redirect === 'https://other.example/' && probes === 2,
        'report the redirect without following it')).then(playlistBrowse).then(collectionOrder).then(versionMarks).then(randomOrder).then(artistBrowse).then(datedPlay).then(recoveredPlay).then(audioConversion)
        .then(hardeningContracts).then(metadataContracts).then(previewContracts).then(() => downloadContracts())
        .then(capabilityAvailability).then(baselineRepairs).then(containerWatchedContracts).then(watchStateContracts).then(catalogueContracts)
        .then(() => settingsContracts()).then(() => remoteContracts()).then(() => liveTvContracts()).then(routeContracts).then(() => {
        step = 'browse';
        return Promise.all([a.browse({ limit: 1 }, jf.host), b.browse({ limit: 1 }, jf.host)]);
    })
        .then(pages => {
            const page = pages[0];
            check(page.total === 3 && !page.exhausted && page.cursor === '1' && page.seekable, 'paging from TotalRecordCount');
            const item = page.items[0];
            check(item.externalIds.Imdb === 'tt1' && item.resumeTicks === '500' && item.favorite, 'user data');
            check(item.season === 0, 'season zero (specials) is kept');
            const auth = jf.calls.map(c => c.options.headers.Authorization);
            check(auth[0].indexOf('Token="token-a"') >= 0 && auth[1].indexOf('Token="token-b"') >= 0,
                'each account sends its own token');
            check(auth[0].indexOf('Device="Living Room"') >= 0, 'header values cannot break out of quotes');
            return a.browse({ limit: 1, cursor: page.cursor }, jf.host);
        }).then(page => {
            check(page.total === 3 && page.items.length === 0 && page.exhausted && page.cursor === null,
                'empty backend pages terminate even when the reported total is stale');
            check(jf.calls[jf.calls.length - 1].url.indexOf('StartIndex=1') > 0, 'the cursor is the next offset');
            return a.browse({ limit: 1, cursor: '2' }, jf.host);
        }).then(page => {
            check(page.items.length === 0 && !page.exhausted && page.cursor === '3',
                'filtered nonempty backend pages advance by their raw row count');
            return a.browse({ limit: 1, offset: 2 }, jf.host);
        }).then(page => {
            check(!page.seekable && jf.calls[jf.calls.length - 1].url.indexOf('StartIndex=2') > 0,
                'a listing starts at the requested row and reports dropped positions');
            return fails(() => a.browse({ limit: 1, offset: 1.5 }, jf.host), 'invalid_cursor');
        }).then(() => {
            return fails(() => a.browse({ cursor: '../1' }, jf.host), 'invalid_cursor');
        }).then(() => {
            step = 'speed test endpoint';
            const nested = createSource({ server: 'https://media.example/proxy/jellyfin///',
                userId: 'ua', token: 'token-a' }, { device: device, capabilities: { 'speedTest': true } });
            return Promise.all([account('ua', 'token-a', { 'speedTest': true }).speedTest({}, jf.host),
                account('ub', 'token-b', { 'speedTest': true }).speedTest({}, jf.host), nested.speedTest({}, jf.host)]);
        }).then(() => {
            const first = jf.speedTests[0];
            check(first.url.replace('{bytes}', '524288').replace('{nonce}', 'warmup-1')
                === 'https://media.example/jf/Playback/BitrateTest?size=524288&_=warmup-1',
                'the byte count and cache nonce reach the authenticated benchmark endpoint');
            check(jf.speedTests[2].url
                === 'https://media.example/proxy/jellyfin/Playback/BitrateTest?size={bytes}&_={nonce}',
                'a nested reverse-proxy base path survives normalization');
            check(first.headers.Authorization === jf.calls[0].options.headers.Authorization
                && jf.speedTests[1].headers.Authorization === jf.calls[1].options.headers.Authorization,
                'benchmarks use the same sanitized, per-account authorization as API requests');
            check(jf.speedTests.every(call => call.url.indexOf('token-') < 0),
                'benchmark URLs contain no account token');
        }).then(() => {
            step = 'lists';
            return a.latest({ limit: 5 }, jf.host);
        }).then(page => {
            check(page.items.length === 2 && page.exhausted, 'latest is a plain array');
            return a.libraries({}, jf.host);
        }).then(result => {
            check(result.items[0].collectionType === 'movies' && result.items[0].posterTag === 'p', 'libraries');
            step = 'details';
            return a.details({ itemId: 'film' }, jf.host);
        }).then(result => {
            const variants = result.item.variants;
            check(variants[0].filename === 'Film (Extended).mkv' && variants[1].filename === 'Film.mp4',
                'only file names leave the server');
            check(JSON.stringify(result).indexOf('private') < 0, 'no server paths');
            check(variants[0].sizeBytes === undefined, 'unsafe sizes are dropped, not rounded');
            check(result.item.runtimeTicks === '72000000000', 'ticks are decimal strings');
            return fails(() => a.details({ itemId: '' }, jf.host), 'missing_id');
        }).then(() => {
            step = 'resolve';
            return a.resolve({ itemId: 'film', variantId: 'theatrical', positionTicks: '0', maxBitrate: 0,
                videoCodecs: ['h264'], restrictVideoCodecs: true }, jf.host);
        }).then(result => {
            check(result.variantId === 'theatrical' && result.playMethod === 'DirectPlay', 'direct play');
            check(result.url.indexOf('https://media.example/jf/Videos/film/stream?') === 0
                && result.url.indexOf('MediaSourceId=theatrical') > 0 && result.url.indexOf('DeviceId=device-1') > 0,
                'stream URL');
            check(result.headers.Authorization.indexOf('Token="token-a"') >= 0
                && result.headers.Authorization.indexOf('DeviceId="device-1"') >= 0, 'stream credentials include device identity');
            check(result.segments.length === 1 && result.segments[0].type === 'Intro', 'known segments only');
            const info = jf.calls.filter(c => c.path === '/Items/film/PlaybackInfo').pop().body;
            check(info.MediaSourceId === 'theatrical' && info.DeviceProfile, 'the edition and profile are sent');
            return a.resolve({ itemId: 'film', variantId: 'extended', positionTicks: '0' }, jf.host);
        }).then(result => {
            check(result.playMethod === 'Transcode'
                && result.url === 'https://media.example/jf/videos/film/master.m3u8?x=1', 'relative transcode');
            return fails(() => a.resolve({ itemId: 'film', variantId: 'extended', positionTicks: '0', forceTranscode: true },
                jf.host), 'cross_origin_stream');
        }).then(() => fails(() => a.resolve({ itemId: 'film', variantId: 'missing', positionTicks: '0' }, jf.host),
            'selected_variant_unavailable'))
        .then(() => {
            step = 'bandwidth precedence';
            const cases = [
                { name: 'automatic uses the measured ceiling', context: { measuredBitrate: 36000000 }, expected: 36000000 },
                { name: 'manual preference beats measurement',
                    context: { preferredMaxBitrate: 20000000, measuredBitrate: 36000000 }, expected: 20000000 },
                { name: 'session override beats manual and measured ceilings',
                    context: { maxBitrate: 8000000, preferredMaxBitrate: 20000000, measuredBitrate: 36000000 },
                    expected: 8000000 },
                { name: 'local unlimited beats manual and measured ceilings',
                    context: { unlimitedLocalNetwork: true, preferredMaxBitrate: 20000000, measuredBitrate: 36000000 },
                    endpoint: { IsLocal: true }, expected: 1000000000 },
                { name: 'server network classification also permits unlimited',
                    context: { unlimitedLocalNetwork: true, measuredBitrate: 36000000 },
                    endpoint: { IsLocal: false, IsInNetwork: true }, expected: 1000000000 },
                { name: 'session override still beats local unlimited',
                    context: { maxBitrate: 8000000, unlimitedLocalNetwork: true, preferredMaxBitrate: 20000000,
                        measuredBitrate: 36000000 }, endpoint: { IsLocal: true }, expected: 8000000 },
                { name: 'remote routes are not made unlimited',
                    context: { unlimitedLocalNetwork: true, measuredBitrate: 36000000 },
                    endpoint: { IsLocal: false, IsInNetwork: false }, expected: 36000000 },
                { name: 'failed classification keeps the measured ceiling',
                    context: { unlimitedLocalNetwork: true, measuredBitrate: 36000000 }, expected: 36000000 },
                { name: 'unmeasured automatic retains the fallback', context: {}, expected: 120000000 }
            ];
            return cases.reduce((pending, example) => pending.then(() => {
                step = 'bandwidth: ' + example.name;
                const playback = server({
                    'GET /System/Endpoint': example.endpoint,
                    'POST /Items/film/PlaybackInfo': call => {
                        const body = call.body;
                        check(body.MaxStreamingBitrate === example.expected
                            && body.DeviceProfile.MaxStreamingBitrate === example.expected
                            && body.DeviceProfile.MaxStaticBitrate === example.expected,
                            'playback negotiation and device profile agree on the effective ceiling');
                        return respond({ MediaSources: [{ Id: 'theatrical', SupportsDirectPlay: true }] });
                    }
                });
                return a.resolve(Object.assign({ itemId: 'film' }, example.context), playback.host);
            }), Promise.resolve());
        })
        .then(() => {
            step = 'quality cannot fall back to the original stream';
            const playback = server({
                'POST /Items/film/PlaybackInfo': { MediaSources: [
                    { Id: 'theatrical', SupportsDirectStream: true }
                ] }
            });
            return fails(() => a.resolve({ itemId: 'film', forceTranscode: true, maxBitrate: 1000000 },
                playback.host), 'selected_variant_unplayable');
        }).then(() => {
            step = 'remux uses the negotiated stream, not the static original';
            const playback = server({
                'POST /Items/film/PlaybackInfo': { MediaSources: [
                    { Id: 'theatrical', SupportsDirectStream: true,
                        DirectStreamUrl: '/videos/film/stream.mkv?VideoCodec=copy&AudioCodec=aac',
                        TranscodingUrl: '/videos/film/master.m3u8' }
                ] }
            });
            return a.resolve({ itemId: 'film', preferRemux: true }, playback.host);
        }).then(result => {
            check(result.playMethod === 'DirectStream'
                && result.url === 'https://media.example/jf/videos/film/stream.mkv?VideoCodec=copy&AudioCodec=aac',
                'server-selected remux preserves its codec negotiation');
        })
        .then(() => {
            step = 'report';
            return a.report({ event: 'start', itemId: 'film', variantId: 'theatrical', playSessionId: 'session',
                playMethod: 'DirectPlay', positionTicks: '10', rate: 1, audioStreamIndex: -1,
                subtitleStreamIndex: 2 }, jf.host);
        }).then(() => {
            const body = jf.calls[jf.calls.length - 1].body;
            check(body.PositionTicks === 10 && body.AudioStreamIndex === undefined && body.SubtitleStreamIndex === 2,
                'report body');
            return fails(() => a.report({ event: 'bogus' }, jf.host), 'invalid_report');
        }).then(() => {
            step = 'item actions';
            return a.runItemAction({ action: 'playlist', itemId: 'film', itemType: 'Movie' }, jf.host);
        }).then(result => {
            check(result.pick && result.pick.kind === 'playlist', 'adding asks where first');
            return a.runItemAction({ action: 'playlist', itemId: 'film', newName: 'Weekend' }, jf.host);
        }).then(result => {
            check(jf.calls[jf.calls.length - 1].body.Ids[0] === 'film', 'with the item in it');
            return a.runItemAction({ action: 'playlist', itemId: 'film', targetId: 'list-1', targetName: 'Mine' },
                jf.host);
        }).then(result => {
            return a.runItemAction({ action: 'delete', itemId: 'film' }, jf.host);
        }).then(result => {
            check(result.pick && result.pick.kind === 'confirm', 'deleting asks first');
            check(!jf.calls.some(c => c.method === 'DELETE'), 'and deletes nothing until confirmed');
            return a.runItemAction({ action: 'delete', itemId: 'film', confirmed: true }, jf.host);
        }).then(result => {
            check(result.changed, 'a confirmed delete reports a change');
            return fails(() => a.runItemAction({ action: 'explode', itemId: 'film' }, jf.host), 'unsupported_action');
        }).then(() => {
            step = 'group';
            return a.groupSend({ action: 'seek', positionTicks: '9007199254740993' }, jf.host);
        }).then(() => {
            check(jf.calls[jf.calls.length - 1].path === '/SyncPlay/Seek', 'seek goes to SyncPlay');
            return fails(() => a.groupSend({ action: 'teleport' }, jf.host), 'invalid_group_action');
        }).then(() => fails(() => a.groupSend({ action: 'repeat', mode: 'Sideways' }, jf.host), 'invalid_group_action'))
            .then(() => Promise.all([a.groupSend({ action: 'repeat', mode: 'RepeatAll' }, jf.host),
                a.groupSend({ action: 'shuffle', value: true }, jf.host), a.groupSend({ action: 'shuffle', value: false }, jf.host),
                a.groupSend({ action: 'ignoreWait', value: true }, jf.host)])).then(() => {
                const sent = jf.calls.slice(-4).map(c => c.path.replace('/SyncPlay/', '') + JSON.stringify(c.body)).join(' ');
                check(sent === 'SetRepeatMode{"Mode":"RepeatAll"} SetShuffleMode{"Mode":"Shuffle"} '
                    + 'SetShuffleMode{"Mode":"Sorted"} SetIgnoreWait{"IgnoreWait":true}',
                    'repeat, shuffle and ignore-wait reach SyncPlay in the bodies the server reads');
        }).then(() => a.clock({}, jf.host)).then(clock => {
            check(clock.received === Date.UTC(2026, 0, 1) && clock.sent === clock.received + 1, 'server clock');
        }).then(() => {
            step = 'browse filters';
            return a.browse({ parentId: 'movies', collectionType: 'movies', limit: 10, sortBy: 'DateCreated',
                filters: { filters: ['IsUnplayed'], genres: ['Drama', 'Sci-Fi'], years: ['2020', '2021'], isHd: true,
                    is3D: false, alphabet: '#' } }, jf.host);
        }).then(() => {
            const url = jf.calls[jf.calls.length - 1].url;
            check(url.indexOf('filters=IsUnplayed') > 0 && url.indexOf('genres=Drama%7CSci-Fi') > 0
                && url.indexOf('years=2020%2C2021') > 0 && url.indexOf('isHd=true') > 0, 'filters reach the server');
            check(url.indexOf('is3D') < 0 && url.indexOf('NameLessThan=A') > 0 && url.indexOf('SortBy=DateCreated') > 0,
                'unset filters stay off, # is before A');
            step = 'errors';
            return fails(() => a.libraries({}, { device: device, isLogEnabled: quiet.isLogEnabled, log: quiet.log,
                http: () => respond({}, 401) }), 'http_401');
        }).then(() => {
            step = 'sign in';
            const login = createSource({}, { device: device });
            const setup = server({
                'GET /System/Info/Public': { Id: 'server-id', ServerName: 'Home', Version: '10.10.0' },
                'GET /Users/Public': [{ Id: 'u1', Name: 'Ann', HasPassword: false, PrimaryImageTag: 't' }],
                'POST /Users/AuthenticateByName': call => call.body.Pw === 'right'
                    ? respond({ AccessToken: 'new-token', ServerId: 'server-id', User: { Id: 'u1', Name: 'Ann' } })
                    : respond({}, 401)
            });
            return login.probe({ server: 'http://jf.local:8096' }, setup.host).then(info => {
                check(info.server === 'http://jf.local:8096' && info.name === 'Home', 'probe finds the server');
                check(info.users[0].hasPassword === false && info.users[0].image.indexOf('/UserImage?userId=u1&tag=t') > 0,
                    'public users');
                check(setup.calls[0].options.headers.Authorization.indexOf('Token=') < 0, 'no token before sign-in');
                return fails(() => login.authenticate({ server: 'http://jf.local:8096', username: 'Ann', password: 'wrong' },
                    setup.host), 'http_401');
            }).then(() => login.authenticate({ server: 'http://jf.local:8096', username: 'Ann', password: 'right' }, setup.host))
                .then(result => {
                    check(result.account === 'u1@server-id' && result.group === 'server-id', 'account identity');
                    check(result.label === 'Ann' && result.detail === 'Home', 'account label');
                    const privateConfiguration = setup.events.find(event => event[0] === 'configuration')[1];
                    check(!result.configuration && privateConfiguration.token === 'new-token'
                        && privateConfiguration.server === 'http://jf.local:8096', 'private draft configuration');
                    const secondLogin = createSource({setupContext: {purpose: 'addProfile'},
                        setupAccount: privateConfiguration}, {device: device});
                    check(secondLogin.setupContext().server === 'http://jf.local:8096',
                        'adding another viewer prefills the saved server without returning its session');
                    const nested = createSource({setupAccount: {server: 'https://media.example/proxy/jellyfin/', token: 'private'}},
                        {device: device}).setupContext();
                    check(nested.server === 'https://media.example/proxy/jellyfin' && !nested.token,
                        'server prefill preserves a reverse-proxy base path and never exposes credentials');
                    const other = server({
                        'GET /System/Info/Public': {Id: 'server-id', ServerName: 'Home'},
                        'POST /Users/AuthenticateByName': {AccessToken: 'other-token', ServerId: 'server-id',
                            User: {Id: 'u2', Name: 'Ben'}}
                    });
                    return secondLogin.authenticate({server: secondLogin.setupContext().server, username: 'Ben', password: 'right'},
                        other.host).then(viewer => {
                            const privateViewer = other.events.find(event => event[0] === 'configuration')[1];
                            check(viewer.group === result.group && viewer.account !== result.account && !viewer.configuration
                                && privateViewer.userId === 'u2' && privateViewer.token === 'other-token',
                                'a second viewer shares only server grouping, not identity or session permission');
                            check(other.calls.every(call => !call.options.headers.Authorization.includes('new-token')),
                                'adding a viewer never authenticates with the saved viewer token');
                            const reconnect = createSource({setupContext: {purpose: 'reconnect'},
                                setupAccount: privateConfiguration}, {device: device});
                            return fails(() => reconnect.authenticate({server: reconnect.setupContext().server,
                                username: 'Ben', password: 'right'}, other.host), 'account_mismatch');
                        });
                });
        }).then(() => {
            step = 'events';
            const events = [];
            const emit = (type, payload) => events.push([type, payload]);
            translate({ MessageType: 'SyncPlayCommand', Data: { Command: 'Pause', When: '2026-01-01T00:00:00.1234567Z',
                PositionTicks: 50, PlaylistItemId: 'e1' } }, emit);
            translate({ MessageType: 'SyncPlayGroupUpdate', Data: { Type: 'UserJoined', Data: 'Ben' } }, emit);
            translate({ MessageType: 'SyncPlayGroupUpdate', Data: { Type: 'GroupDoesNotExist', Data: '' } }, emit);
            translate({ MessageType: 'Playstate', Data: { Command: 'Seek', SeekPositionTicks: 7 } }, emit);
            translate({ MessageType: 'GeneralCommand', Data: { Name: 'SetVolume', Arguments: { Volume: '40' } } }, emit);
            translate({ MessageType: 'GeneralCommand', Data: { Name: 'Unknown' } }, emit);
            translate({ MessageType: 'LibraryChanged', Data: {} }, emit);
            check(events.length === 6, 'unknown commands are dropped');
            translate({ MessageType: 'UserDataChanged', Data: { UserId: 'u', UserDataList: [
                { ItemId: 'film', IsFavorite: true }, null, 'film', { ItemId: '' }, { ItemId: 7 }, { ItemId: '..' },
                { ItemId: 'show', Played: true }] } }, emit);
            for (const data of [null, 'film', { UserDataList: 'film' }, { UserDataList: [{ ItemId: null }] }])
                translate({ MessageType: 'UserDataChanged', Data: data }, emit);
            check(events.length === 8 && events.slice(6).every(event => event[0] === 'changed')
                && events[6][1].itemId === 'film' && events[7][1].itemId === 'show',
                'a user data change refreshes each named item, and nothing else');
            events.length = 6;
            check(events[0][1].command === 'pause' && events[0][1].at === Date.UTC(2026, 0, 1, 0, 0, 0, 123)
                && events[0][1].positionTicks === '50', 'group command');
            check(events[1][1].type === 'participantJoined' && events[1][1].name === 'Ben', 'participants');
            check(events[2][1].code === 'group_missing', 'group errors');
            check(events[3][1].command === 'seek' && events[3][1].positionTicks === '7', 'remote seek');
            check(events[4][1].command === 'volume' && events[4][1].value === 40, 'remote volume');
            check(events[5][0] === 'changed', 'library changes');
            // The group's repeat and shuffle policy travels with its queue.
            const queues = [];
            const queue = (repeat, shuffle) => translate({ MessageType: 'SyncPlayGroupUpdate', Data: { Type: 'PlayQueue',
                Data: { LastUpdate: '2026-01-01T00:00:00Z', Playlist: [{ ItemId: 'film', PlaylistItemId: 'e1' }],
                    PlayingItemIndex: 0, StartPositionTicks: 0, Reason: 'RepeatMode', RepeatMode: repeat,
                    ShuffleMode: shuffle } } }, (type, payload) => queues.push(payload));
            queue('RepeatAll', 'Shuffle');
            queue('Sideways', 'Sorted');
            check(queues[0].repeatMode === 'RepeatAll' && queues[0].shuffled === true && queues[0].reason === 'RepeatMode',
                'queue updates carry the group repeat and shuffle modes');
            check(queues[1].repeatMode === undefined && queues[1].shuffled === false, 'unknown modes are left out');

            // The socket: opened with the account's credentials, kept alive once.
            const sockets = [];
            const sent = [];
            let wake = [];
            const host = { emit: emit, delay: () => new Promise(resolve => wake.push(resolve)),
                socket: (url, options) => {
                    const socket = { url: url, options: options, send: text => sent.push(JSON.parse(text)),
                        close: () => {} };
                    sockets.push(socket);
                    return socket;
                } };
            const stop = connect(host, 'wss://media.example/jf/socket?api_key=t', { Authorization: 'x' });
            const socket = sockets[0];
            socket.onopen();
            socket.onmessage(JSON.stringify({ MessageType: 'ForceKeepAlive', Data: 60 }));
            socket.onmessage(JSON.stringify({ MessageType: 'ForceKeepAlive', Data: 60 }));
            socket.onmessage('not json');
            const waiting = wake;
            wake = [];
            waiting.forEach(resolve => resolve());
            return Promise.resolve().then(() => null).then(() => {
                check(sent.filter(m => m.MessageType === 'KeepAlive').length === 3, 'one keep-alive loop at a time');
                socket.onclose();
                check(wake.length === 2, 'a dropped socket waits before reconnecting');
                const staleBefore = events.filter(e => e[0] === 'userStateStale').length;
                check(staleBefore === 0, 'initial socket open does not emit userStateStale');
                const reconnectWake = wake;
                wake = [];
                reconnectWake.forEach(resolve => resolve());
                return Promise.resolve().then(() => null).then(() => {
                    check(sockets.length === 2, 'reconnect opens a fresh socket');
                    sockets[1].onopen();
                    sockets[1].onopen(); // A repeated callback is still the same connection.
                    const stale = events.filter(e => e[0] === 'userStateStale');
                    check(stale.length === 1 && JSON.stringify(stale[0][1]) === '{}',
                        'reconnecting after a break emits userStateStale');
                    stop();
                });
            });
        });
}
