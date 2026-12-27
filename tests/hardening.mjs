// SPDX-License-Identifier: MPL-2.0
import { createSource, normalizeServer } from '../logic/provider.mjs';
import { logging } from './host.mjs';

const base = 'https://media.example/jf';
const token = 'fixture-private-token';
const password = 'fixture-private-password';
const reply = (value, status = 200) => ({ status: status, body: value === undefined ? '' : JSON.stringify(value) });
const sequence = (cases, test) => cases.reduce((pending, example) => pending.then(() => test(example)), Promise.resolve());

function check(value, message) {
    if (!value)
        throw new Error('hardening contract: ' + message);
}

function fails(call, code) {
    return Promise.resolve().then(call).then(() => {
        throw new Error('hardening contract: expected ' + code);
    }, error => check(error.message === code, 'expected ' + code + ', got ' + error.message));
}

function fixture(dispatch, capabilities = {}) {
    const calls = [];
    const logs = [];
    const events = [];
    const host = Object.assign(logging(['trace', 'debug', 'warn'], logs), {
        device: { id: 'device-1', name: 'Room' },
        emit: (type, payload) => events.push({ type: type, payload: payload }),
        http: (url, options) => {
            check(url.startsWith(base + '/'), 'the request uses the configured origin and reverse-proxy prefix');
            const relative = url.slice(base.length);
            const entry = { path: relative.split('?')[0], url: url, options: options };
            calls.push(entry);
            return Promise.resolve(dispatch(entry));
        }
    });
    const source = createSource({ server: base, userId: 'u', token: token }, { device: host.device, capabilities: capabilities });
    return { source: source, host: host, calls: calls, logs: logs, events: events };
}

function transport() {
    let response;
    const f = fixture(call => response(call));
    const authenticate = () => f.source.authenticate({ server: base, username: 'test', password: password }, f.host);
    const sensitive = token + '/' + password + '?secret=' + password;
    const statuses = [302, 401, 403, 500, 503, 504];
    return sequence(statuses, status => {
        response = () => ({ status: status, location: 'https://foreign.example/' + sensitive, body: sensitive });
        return fails(authenticate, 'http_' + status);
    }).then(() => sequence([
        [() => ({ status: 200, body: '<html>' + sensitive }), 'invalid_response'],
        [() => ({ status: 200, body: { message: sensitive } }), 'invalid_response'],
        [() => ({ status: sensitive, body: sensitive }), 'network_error'],
        [() => null, 'network_error'],
        [() => { throw new Error(sensitive); }, 'network_error'],
        [() => Promise.reject(new Error(sensitive)), 'network_error'],
        [() => Promise.reject(new Error('operation_timeout')), 'operation_timeout'],
        [() => Promise.reject('request_denied'), 'request_denied'],
        [() => reply(null), 'invalid_credentials'],
        [() => reply({ AccessToken: 17, User: { Id: 'u' } }), 'invalid_credentials'],
        [() => reply({ AccessToken: token, User: { Id: '..' } }), 'invalid_credentials']
    ], ([handler, code]) => {
        response = handler;
        return fails(authenticate, code);
    })).then(() => {
        check(f.calls.every(call => call.path === '/Users/AuthenticateByName'
            && !call.options.headers.Authorization.includes(token) && !call.url.includes(password)
            && JSON.parse(call.options.body).Pw === password), 'password login sends its password only in the body and no saved account token');
        check(f.logs.length === statuses.length && f.logs.every((log, index) => log.fields.status === statuses[index]
            && log.fields.method === 'POST'), 'HTTP failures log only numeric status and fixed request method');
        check(!JSON.stringify(f.logs).includes('fixture-private') && f.events.length === 0,
            'no secrets reach diagnostics or configuration after a failed sign-in');
        response = call => {
            if (call.path === '/System/Info/Public')
                return reply({ Id: 'server' });
            if (call.path === '/Users/Public')
                return reply([null, { Id: '..' }, { Id: 'public/user', Name: 'Viewer', PrimaryImageTag: 'a&b?c' }]);
            return reply(true);
        };
        return f.source.probe({ server: base }, f.host);
    }).then(result => {
        check(result.users.length === 1
            && result.users[0].image === base + '/UserImage?userId=public%2Fuser&tag=a%26b%3Fc',
            'partial public users are tolerated and artwork identifiers are escaped');
        response = () => reply({ Authenticated: 'true', Code: '123456' });
        return fails(() => f.source.quickConnectStart({ server: base }, f.host), 'invalid_response')
            .then(() => f.source.quickConnectPoll({ server: base, secret: 'code/secret?&' }, f.host));
    }).then(result => {
        const call = f.calls[f.calls.length - 1];
        check(result.authenticated === false && call.url.endsWith('?Secret=code%2Fsecret%3F%26')
            && !call.options.headers.Authorization.includes(token), 'Quick Connect requires a boolean confirmation and scopes its secret to the server endpoint');
    });
}

function catalogue() {
    let payload;
    const film = { Id: 'film', Type: 'Movie', Name: 'One', MediaSources: [
        null, { Name: 'No identity' }, { Id: '' }, { Id: 'edition', Container: 17, MediaStreams: [
            null, { Type: 'Subtitle', Index: '2' }, { Type: 'Attachment', Index: 1 },
            { Type: 'Audio', Index: 0, Language: 'pt-BR', IsDefault: true }
        ] }, { Id: 'remote', Path: 'https://example.com/movie?Token=' + token, IsRemote: true, MediaStreams: {} }
    ], Genres: {}, Tags: ['proper', 3], Studios: [null, { Name: 'Studio' }, { Name: 2 }],
        People: [null, {}, { Id: 'person' }], ExternalUrls: [{ Url: 'https://external.example/info' },
            null, { Url: 'javascript:bad' }, { Url: 'https://secret:password@external.example/item' }],
        UserData: { PlaybackPositionTicks: '0009007199254740993' } };
    const f = fixture(() => reply(payload));
    const browse = args => f.source.browse(Object.assign({ limit: 2 }, args), f.host);
    return sequence([
        [null, null, null, true, false],
        [{ Items: {} }, null, null, true, false],
        [{ Items: [], TotalRecordCount: 900 }, 900, null, true, false],
        [{ Items: [null, film], TotalRecordCount: -1 }, null, '2', false, false],
        [{ Items: [{}, film], TotalRecordCount: 1 }, null, '2', false, false],
        [{ Items: [null, film], TotalRecordCount: '50' }, null, '2', false, false],
        [{ Items: [null, film], TotalRecordCount: 4 }, 4, '2', false, false],
        [{ Items: [film], TotalRecordCount: 4 }, 4, '1', false, false],
        [[null, film], null, '2', false, false],
        [{ Items: [film], TotalRecordCount: 1 }, 1, null, true, true]
    ], ([body, total, cursor, exhausted, seekable]) => {
        payload = body;
        return browse().then(result => check(result.total === total && result.cursor === cursor
            && result.exhausted === exhausted && result.seekable === seekable, 'raw row counts and credible positions govern paging'));
    }).then(() => {
        payload = [film, { Id: 'extra' }];
        return f.source.latest({ limit: 1 }, f.host).then(result =>
            check(result.items.length === 1 && result.exhausted && result.cursor === null,
                'the finite latest endpoint cannot repeat an oversized response'));
    }).then(() => {
        payload = { Items: [film] };
        return browse().then(result => {
            const row = result.items[0];
            check(result.exhausted && row.resumeTicks === '9007199254740993'
                && row.variants.length === 2 && row.variants[0].streams.length === 1
                && row.variants[0].streams[0].index === 0 && row.variants[0].streams[0].language === 'pt-BR'
                && row.variants[0].streams[0].default, 'valid resume and audio metadata survive malformed variant rows');
            check(row.variants[0].container === '' && row.variants[1].filename === '' && row.variants[1].streams.length === 0
                && JSON.stringify(row).indexOf(token) < 0, 'remote source URLs and invalid optional fields are omitted');
            check(row.genres.length === 0 && row.tags.length === 1 && row.studios[0] === 'Studio'
                && row.people.length === 1 && row.links.length === 1, 'malformed optional catalogue data cannot discard its item');
        });
    }).then(() => {
        const before = f.calls.length;
        return sequence(['9223372036854775807', Infinity, '-1', NaN], cursor => fails(() => browse({ cursor: cursor }), 'invalid_cursor'))
            .then(() => sequence(['', '..', '.', ' ', 'film\n', '\ud800'], itemId =>
                fails(() => f.source.resolve({ itemId: itemId, videoPreviews: true, unlimitedLocalNetwork: true }, f.host), 'missing_id')))
            .then(() => f.source.items({ ids: [null, 'bad,id', '..'] }, f.host))
            .then(result => check(f.calls.length === before && result.items.length === 0 && result.exhausted,
                'invalid IDs and overflowing cursors make no requests, and empty bulk lookup cannot enumerate the library'));
    }).then(() => {
        payload = null;
        return fails(() => f.source.details({ itemId: 'film' }, f.host), 'missing_id')
            .then(() => f.source.details({ itemId: 'opaque/𝄞?' }, f.host).catch(() => {
                check(f.calls[f.calls.length - 1].path === '/Items/opaque%2F%F0%9D%84%9E%3F',
                    'opaque IDs can include escaped separators and valid Unicode');
            }));
    }).then(() => sequence(['https://media.example/%2e%2e/jf', 'https://media.example/jf/%0d',
        'https://media.example/%ZZ', 'https://media.example/jf/../other'], address =>
        fails(() => normalizeServer(address), 'invalid_server')));
}

function playback() {
    let info;
    let markers;
    let preview;
    let endpoint;
    const f = fixture(call => {
        if (call.path === '/Items/film/PlaybackInfo')
            return reply(info);
        if (call.path === '/System/Endpoint')
            return reply(endpoint);
        if (call.path === '/MediaSegments/film')
            return Array.isArray(markers) ? reply({ Items: markers }) : markers;
        return reply(preview);
    });
    const resolve = args => f.source.resolve(Object.assign({ itemId: 'film' }, args), f.host);
    const negotiate = source => { info = { PlaySessionId: 'session', MediaSources: [null, { Id: '..' }, source] }; };
    markers = reply(undefined, 404);
    const hls = '/Videos/film/master.m3u8?VideoCodec=h264';
    const remux = '/Videos/film/stream.mkv?VideoCodec=copy';
    return sequence([
        [null, 'selected_variant_unavailable'], [{ MediaSources: [] }, 'selected_variant_unavailable'],
        [{ MediaSources: null }, 'selected_variant_unavailable'], [{ MediaSources: {} }, 'selected_variant_unavailable'],
        [{ MediaSources: [null, { SupportsDirectPlay: true }] }, 'selected_variant_unavailable'],
        [{ ErrorCode: 'NoCompatibleStream' }, 'playback_unavailable'], [[{ Id: 'edition' }], 'playback_unavailable']
    ], ([body, code]) => {
        info = body;
        return fails(resolve, code);
    }).then(() => {
        negotiate({ Id: 'edition', Container: {}, MediaStreams: null, LiveStreamId: 'live/source', SupportsDirectPlay: true });
        return resolve().then(result => check(result.variantId === 'edition' && result.playMethod === 'DirectPlay'
            && result.streams.length === 0 && result.url.includes('LiveStreamId=live%2Fsource'),
            'default source selection skips malformed entries and propagates the opened live source ID'));
    }).then(() => fails(() => resolve({ variantId: 'missing' }), 'selected_variant_unavailable'))
        .then(() => sequence([
            [{ maxHeight: 720 }, {}, 'Transcode'],
            [{ maxHeight: 720 }, { MediaStreams: [{ Type: 'Video', Index: 0, Height: '480' }] }, 'Transcode'],
            [{ maxHeight: 720 }, { MediaStreams: [{ Type: 'Video', Index: 0, Height: 480 }] }, 'DirectPlay'],
            [{ maxHeight: 720 }, { MediaStreams: [{ Type: 'Audio', Index: 0 }] }, 'DirectPlay'],
            [{ maxBitrate: 8000000 }, { Bitrate: 16000000 }, 'Transcode'],
            [{ restrictVideoCodecs: true, videoCodecs: [' H264 ', 'bad,codec'] },
                { MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'HEVC' }] }, 'Transcode'],
            [{ forceTranscode: true }, { MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }] }, 'Transcode']
        ], ([args, source, expected]) => {
            negotiate(Object.assign({ Id: 'edition', SupportsDirectPlay: true, TranscodingUrl: hls }, source));
            return resolve(args).then(result => {
                check(result.playMethod === expected, 'quality negotiation is respected with partial and complete source metadata');
                if (expected === 'Transcode')
                    check(result.url.includes('allowvideostreamcopy=false') && result.url.includes('enableautostreamcopy=false'),
                        'transcode URL cannot copy video when direct video fails the caller’s constraints');
            });
        })).then(() => {
            endpoint = null;
            negotiate({ Id: 'edition', SupportsDirectPlay: true });
            return resolve({ maxBitrate: 2000000000, unlimitedLocalNetwork: true }).then(() => {
                const call = f.calls.filter(call => call.path.endsWith('/PlaybackInfo')).pop();
                const body = JSON.parse(call.options.body);
                check(body.MaxStreamingBitrate === 1000000000 && body.DeviceProfile.MaxStreamingBitrate === 1000000000,
                    'body and device profile share the same bounded bitrate');
                return resolve({ unlimitedLocalNetwork: true, measuredBitrate: 31415926 });
            }).then(() => {
                const call = f.calls.filter(call => call.path.endsWith('/PlaybackInfo')).pop();
                check(JSON.parse(call.options.body).MaxStreamingBitrate === 31415926,
                    'a null locality response preserves the measured bitrate');
            });
        }).then(() => sequence([
            ['https://foreign.example/stream.m3u8', 'cross_origin_stream'],
            ['https://media.example@foreign.example/stream.m3u8', 'cross_origin_stream'],
            ['http://media.example/jf/stream.m3u8', 'cross_origin_stream'],
            ['//foreign.example/stream.m3u8', 'invalid_stream_url'],
            ['file:///tmp/video', 'invalid_stream_url'],
            ['/Videos/../secret/stream', 'invalid_stream_url'],
            ['/Videos/%2e%2E/secret/stream', 'invalid_stream_url'],
            ['/Videos/%ZZ/stream', 'invalid_stream_url'],
            ['/Videos/film/stream?Other=%ZZ', 'invalid_stream_url'],
            ['/Videos/film/stream#ignored', 'invalid_stream_url'],
            ['/Videos/film/stream\nignored', 'invalid_stream_url'],
            [17, 'invalid_stream_url'],
            ['/Videos/film/stream?V%69deoCodec=%63opy', 'selected_variant_unplayable'],
            ['/Videos/film/stream?VideoCodec=h264&videocodec=h264', 'selected_variant_unplayable'],
            ['/Videos/film/stream?StatiC=tr%75e', 'selected_variant_unplayable']
        ], ([url, code]) => {
            negotiate({ Id: 'edition', SupportsDirectStream: true, DirectStreamUrl: remux, TranscodingUrl: url });
            return fails(() => resolve({ forceTranscode: true }), code);
        })).then(() => {
            negotiate({ Id: 'edition', SupportsDirectStream: true, DirectStreamUrl: 'https://foreign.example/stream',
                TranscodingUrl: '/jf/Videos/film/master.m3u8?VideoCodec=h264&A%50I%5FKEY=' + token
                    + '&X-Emby-Token=' + token + '&password=' + password + '&ordinary=a%26b' });
            return resolve({ preferRemux: true });
        }).then(result => {
            check(result.playMethod === 'Transcode' && result.url === base + '/Videos/film/master.m3u8?VideoCodec=h264&ordinary=a%26b'
                && result.headers.Authorization.includes(token), 'unsafe remux falls through to a sanitized transcode on the same edition');
            negotiate({ Id: 'edition', SupportsDirectStream: true, DirectStreamUrl: 'https://MEDIA.EXAMPLE:443/jf' + remux,
                TranscodingUrl: false });
            return resolve();
        }).then(result => {
            check(result.playMethod === 'DirectStream' && result.url === base + remux,
                'malformed preferred transcode can fall back to valid same-origin remux');
            negotiate({ Id: 'edition', TranscodingUrl: hls, SupportsTranscoding: false });
            return fails(resolve, 'selected_variant_unplayable');
        }).then(() => {
            const converted = '/Videos/film/master.m3u8?VideoCodec=h264&AudioStreamIndex=2';
            negotiate({ Id: 'edition', MediaStreams: [{ Type: 'Subtitle', Index: 5, Codec: 'dvbsub' }],
                TranscodingUrl: converted + '&SubtitleStreamIndex=5&SubtitleMethod=Encode&TranscodeReasons=SubtitleCodecNotSupported' });
            return resolve({ audioStreamIndex: 1, subtitleStreamIndex: -1 }).then(result => {
                check(result.audioStreamIndex === 2 && result.subtitleStreamIndex === 5,
                    'the tracks in a converted stream are those the server says, not those asked for');
                check(result.streams.some(track => track.index === 5 && !track.external)
                    && String(result.conversionReasons) === 'subtitlesBurnedIn',
                    'the converted track list and reason identify the delivered broadcast subtitle');
                negotiate({ Id: 'edition', TranscodingUrl: converted });
                return resolve({ subtitleStreamIndex: 5 });
            }).then(result => {
                check(result.audioStreamIndex === 2 && result.subtitleStreamIndex === -1, 'no subtitle in the stream is said too');
                negotiate({ Id: 'edition', TranscodingUrl: hls + '&SubtitleStreamIndex=-1' });
                return resolve({ subtitleStreamIndex: 5 });
            }).then(result => {
                check(result.subtitleStreamIndex === -1 && result.audioStreamIndex === undefined,
                    'an explicit Off does not depend on a delivered audio index');
                negotiate({ Id: 'edition', TranscodingUrl: converted + '&SubtitleStreamIndex=5&SubtitleStreamIndex=6' });
                return resolve({ subtitleStreamIndex: 5 });
            }).then(result => {
                check(result.audioStreamIndex === 2 && result.subtitleStreamIndex === undefined,
                    'conflicting subtitle indexes do not confirm a burn or Off');
                negotiate({ Id: 'edition', TranscodingUrl: hls });
                return resolve({ audioStreamIndex: 1, subtitleStreamIndex: 5 });
            }).then(result => check(result.audioStreamIndex === undefined && result.subtitleStreamIndex === undefined,
                'a server that does not say is not spoken for'));
        }).then(() => {
            negotiate({ Id: 'edition', TranscodingUrl: '/Videos/film/master.m3u8?VideoCodec=hevc' });
            return fails(() => resolve({ videoCodecs: ['h264'], restrictVideoCodecs: true }), 'selected_variant_unplayable');
        }).then(() => {
            const tile = { Width: 320, Height: 180, TileWidth: 4, TileHeight: 4, ThumbnailCount: 200, Interval: 1000 };
            preview = { Id: 'some-other-item', Trickplay: { edition: { 320: tile } } };
            markers = [null, {}, { Type: 'constructor', StartTicks: 0, EndTicks: 1 },
                { Type: 'Intro', StartTicks: '0000', EndTicks: 100 }, { Type: 'Outro', StartTicks: '9007199254740993', EndTicks: '9223372036854775807' },
                { Type: 'Intro', EndTicks: 700 }, { Type: 'Preview', StartTicks: 100, EndTicks: 100 },
                { Type: 'Recap', StartTicks: 1000, EndTicks: 10 }, { Type: 'Commercial', StartTicks: 0, EndTicks: '9223372036854775808' }];
            negotiate({ Id: 'edition', SupportsDirectPlay: true, MediaStreams: [
                null, { Type: 'Attachment', Index: 0 }, { Type: 'Subtitle', Index: -1 },
                { Type: 'Audio', Index: 2, Language: 'en-US', IsDefault: true, Channels: 6, DisplayTitle: 'Main' },
                { Type: 'Subtitle', Index: 3, Language: 'pt-BR', IsForced: true, IsExternal: true,
                    DeliveryUrl: '/Videos/film/edition/Subtitles/3/Stream.srt?token=' + token + '&start=0' },
                { Type: 'Subtitle', Index: 4, Codec: 'ass', DeliveryMethod: 'External', IsDefault: true,
                    DeliveryUrl: 'https://MEDIA.EXAMPLE:443/jf/Videos/film/edition/Subtitles/4/Stream.ass' },
                { Type: 'Subtitle', Index: 5, IsExternal: true, DeliveryUrl: '//foreign.example/sidecar.ass' },
                { Type: 'Subtitle', Index: 6, IsExternal: 'false', IsForced: 'false' }
            ] });
            return resolve({ variantId: 'edition', audioStreamIndex: 2, subtitleStreamIndex: -1, videoPreviews: true }).then(result => {
                const [audio, sidecar, extracted, unsafe, embedded] = result.streams;
                check(result.streams.length === 5 && audio.index === 2 && audio.language === 'en-US'
                    && audio.default && audio.channels === 6 && audio.title === 'Main', 'native audio metadata and language tags retain their values');
                check(sidecar.forced && sidecar.external && sidecar.language === 'pt-BR'
                    && sidecar.url === base + '/Videos/film/edition/Subtitles/3/Stream.srt?start=0'
                    && extracted.external && extracted.default && extracted.url.startsWith(base + '/'),
                    'external sidecars and extracted subtitles keep sanitized edition-bound delivery URLs');
                check(unsafe.external && unsafe.url === undefined && !embedded.external && !embedded.forced,
                    'unsafe sidecar URLs and non-boolean flags cannot enable delivery');
                check(!result.trickplay && result.segments.length === 2 && result.segments[0].startTicks === '0'
                    && result.segments[1].type === 'Outro' && result.segments[1].endTicks === '9223372036854775807',
                    'wrong-item previews and invalid marker ranges are dropped, with exact intro and credits ticks preserved');
                const call = f.calls.filter(call => call.path.endsWith('/PlaybackInfo')).pop();
                const asked = JSON.parse(call.options.body);
                check(asked.SubtitleStreamIndex === -1, 'subtitle Off is negotiated as its explicit native index');
                check(asked.AudioStreamIndex === 2 && asked.MediaSourceId === 'edition',
                    'the chosen audio is negotiated with the edition its index belongs to');
                check(asked.DeviceProfile.SubtitleProfiles.some(p => p.Format === 'dvbsub' && p.Method === 'Embed'),
                    'naming a broadcast subtitle does not turn direct play into a conversion');
                preview.Id = 'film';
                preview.Trickplay.edition[320] = Object.assign({}, tile, { TileWidth: 2147483648 });
                markers = reply({ Items: {} });
                return resolve({ videoPreviews: true });
            }).then(result => check(!result.trickplay && result.segments.length === 0,
                'overflowing tile geometry and malformed optional marker lists leave playback usable'));
        });
}

function reporting() {
    const f = fixture(() => reply(undefined, 204));
    return fails(() => f.source.report({ event: 'constructor', itemId: 'film' }, f.host), 'invalid_report')
        .then(() => fails(() => f.source.report({ event: 'progress', itemId: '..' }, f.host), 'missing_id'))
        .then(() => fails(() => f.source.progress({ itemId: 'film', positionTicks: '9223372036854775808' }, f.host), 'invalid_position'))
        .then(() => {
            check(f.calls.length === 0, 'malformed reports do not make requests or advance any progress state');
            return f.source.report({ event: 'progress', itemId: 'film', variantId: 'edition', playSessionId: 'session',
                positionTicks: '9007199254740993', audioStreamIndex: 0, subtitleStreamIndex: -1, paused: true }, f.host);
        }).then(() => f.source.progress({ itemId: 'film', positionTicks: '0' }, f.host))
        .then(() => {
            const [progress, resume] = f.calls.filter(call => call.path !== '/System/Info/Public');
            const body = JSON.parse(progress.options.body);
            check(progress.path === '/Sessions/Playing/Progress' && body.MediaSourceId === 'edition'
                && body.PlaySessionId === 'session' && body.AudioStreamIndex === 0 && body.SubtitleStreamIndex === -1 && body.IsPaused
                && /"PositionTicks":9007199254740993/.test(progress.options.body), 'playback progress preserves the session, tracks and exact ticks');
            check(resume.path === '/UserItems/film/UserData' && JSON.parse(resume.options.body).PlaybackPositionTicks === 0,
                'a separate resume reset is scoped to the current Jellyfin user');
        });
}

function remote() {
    const play = { Id: 'target', DeviceId: 'peer', Capabilities: { SupportsMediaControl: true },
        PlayState: { MediaSourceId: 'edition', AudioStreamIndex: 2 }, NowPlayingQueue: [null],
        NowPlayingItem: { Id: 'film', MediaSources: [], RunTimeTicks: null } };
    const tile = { Width: 320, Height: 180, TileWidth: 4, TileHeight: 4, ThumbnailCount: 200, Interval: 1000 };
    const f = fixture(call => {
        if (call.path === '/Sessions')
            return reply([null, {}, Object.assign({}, play, { Id: '..' }), play]);
        return reply({ Id: 'film', RunTimeTicks: '9007199254740993',
            MediaSources: [null, { Id: 'edition', MediaStreams: [
                { Type: 'Audio', Index: 2, Language: 'en-US' }, null, { Type: 'Audio', Index: 2 },
                { Type: 'Subtitle', Index: 2147483648 }
            ] }], Trickplay: { edition: { invalid: Object.assign({}, tile, { TileWidth: 100 }),
                smaller: Object.assign({}, tile, { Width: 256 }) } } });
    }, { remoteTargets: true });
    return f.source.remoteTargets({}, f.host).then(result => {
        check(result.targets.length === 1 && result.targets[0].id === 'target', 'invalid session records are ignored');
        return f.source.remoteState({ targetId: 'target', videoPreviews: true }, f.host);
    }).then(state => {
        check(state.runtimeTicks === '9007199254740993' && state.audioTracks.length === 1
            && state.audioTracks[0].selected && state.subtitleTracks.length === 0 && state.preview.width === 256,
            'partial sessions hydrate the same edition and choose the closest native-compatible sprite sheet');
        return fails(() => f.source.remoteQueue({ targetId: 'target' }, f.host), 'remote_queue_unavailable');
    }).then(() => fails(() => f.source.remoteState({ targetId: '..' }, f.host), 'invalid_target'));
}

export function hardeningContracts() {
    return transport().then(catalogue).then(playback).then(reporting).then(remote);
}
