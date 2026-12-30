// SPDX-License-Identifier: MPL-2.0
import { createSource } from '../logic/provider.mjs';
import { logging } from './host.mjs';
const check = (value, message) => { if (!value) throw new Error('download contract: ' + message); };
const fails = (operation, code) => Promise.resolve().then(operation).then(() => {
    throw new Error('download contract: expected ' + code);
}, error => check(error.message === code, 'expected ' + code + ', got ' + error.message));

export function downloadContracts() {
    const calls = [];
    const logs = [];
    const base = 'https://media.example/jf';
    let policy = { EnableContentDownloading: true, EnableMediaPlayback: true,
        EnableVideoPlaybackTranscoding: true, EnableAudioPlaybackTranscoding: true };
    let parts = [];
    let urlMode = 'http';
    let session = 0;
    let cleanupStatus = 200;
    const file = id => ({ Id: id, Name: id, Protocol: 'File', VideoType: 'VideoFile', Container: 'mkv',
        RunTimeTicks: 100000000, Size: 6000000, MediaStreams: [{ Type: 'Video', Width: 1920, Height: 1080 }] });
    let sources = [file('extended'), file('theatrical')];
    const song = { Id: 'song', Protocol: 'File', Container: 'flac', RunTimeTicks: 2400000000, Size: 9000000,
        MediaStreams: [{ Type: 'Audio', Codec: 'flac' }] };
    let songFlags = {};
    let songUrl = '/audio/song/stream.mp4';
    const sink = logging(['trace', 'debug', 'warn'], logs);
    const host = { device: { id: 'device' }, isLogEnabled: sink.isLogEnabled, log: sink.log, http: (url, options) => {
        check(url.indexOf(base + '/') === 0, 'authenticated requests preserve account server base path');
        const path = url.slice(base.length).split('?')[0];
        const body = options.body ? JSON.parse(options.body) : {};
        calls.push({ path: path, url: url, body: body, method: options.method, headers: options.headers });
        let result;
        if (path === '/System/Info/Public') result = { Version: '12.4.0' };
        else if (path === '/Users/u') result = { Policy: policy };
        else if (path === '/Items/film') result = { Id: 'film', MediaType: 'Video', MediaSources: sources };
        else if (path === '/Items/song') result = Object.assign({ Id: 'song', MediaType: 'Audio', MediaSources: [song] }, songFlags);
        else if (path === '/Items/song/PlaybackInfo') {
            const wanted = body.DeviceProfile.TranscodingProfiles;
            check(wanted.length === 1 && wanted[0].Type === 'Audio' && wanted[0].Container === 'mp4' && wanted[0].Protocol === 'http'
                && !wanted[0].VideoCodec && wanted[0].AudioCodec === 'aac', 'a song is converted as sound alone');
            result = { PlaySessionId: 'song-session', MediaSources: [{ Id: 'song', SupportsTranscoding: true, TranscodingUrl: songUrl
                + '?MediaSourceId=song&PlaySessionId=song-session&AudioCodec=aac&AudioBitrate=128000&ApiKey=secret-token' }] };
        } else if (/^\/Videos\/[^/]+\/AdditionalParts$/.test(path)) result = { Items: parts };
        else if (path === '/Videos/ActiveEncodings')
            return Promise.resolve({ status: cleanupStatus, body: '' });
        else if (path === '/Items/film/PlaybackInfo') {
            const playSession = 'download-' + ++session;
            check(body.MediaSourceId === 'theatrical' && body.EnableDirectPlay === false && body.EnableDirectStream === false
                && body.AllowVideoStreamCopy === false && body.AllowAudioStreamCopy === false && !body.AutoOpenLiveStream,
                'download negotiates exact edition with real encoding and no live sessions');
            const profile = body.DeviceProfile;
            check(profile.TranscodingProfiles[0].Protocol === 'http' && profile.TranscodingProfiles[0].VideoCodec === 'h264'
                && profile.TranscodingProfiles[0].AudioCodec === 'aac' && profile.DirectPlayProfiles.length === 0,
                'download profile negotiates progressive media, not playback HLS');
            check(body.MaxStreamingBitrate === 3000000 && profile.CodecProfiles[0].Conditions[0].Value === '720'
                && profile.CodecProfiles[0].Conditions.some(condition => condition.Property === 'Width' && condition.Value === '1280'),
                'quality ceilings include width so server bitrate presets cannot discard the requested height');
            const url = '/Videos/film/' + (urlMode === 'hls' ? 'master.m3u8' : 'stream.mp4')
                + '?MediaSourceId=theatrical&PlaySessionId=' + playSession + '&VideoCodec='
                + (urlMode === 'copy' ? '%63opy' : 'h264') + '&AudioCodec=aac&ApiKey=secret-token&api_key=secret-token'
                + '&X%2DEmby%2DToken=secret-token&Secret=private-secret&Tag=hello+world&Static=' + (urlMode === 'static' ? 'TrUe' : 'false')
                + (urlMode === 'duplicate' ? '&AudioCodec=aac' : urlMode === 'malformed' ? '&Ignored=%ZZ' : '');
            result = { PlaySessionId: urlMode === 'bad-session' ? '..' : playSession,
                MediaSources: urlMode === 'missing-source' ? null : [null, { Id: 'theatrical', SupportsTranscoding: true,
                    TranscodingUrl: urlMode === 'cross-origin' ? 'https://evil.example' + url : url }] };
        } else throw new Error('unexpected_request:' + path);
        return Promise.resolve({ status: 200, body: JSON.stringify(result) });
    } };
    const source = createSource({ server: base, userId: 'u', token: 'secret-token' }, host);
    const args = { itemId: 'film', mode: 'transcoded', variantId: 'theatrical', maxBitrate: 3000000, maxHeight: 720 };
    let first;
    sources = [null, { Name: 'Missing identity' }, ...sources];
    return source.browserDownload({ itemId: 'film' }, host).then(link => {
        check(link.signedIn === true && link.url === base + '/Items/film/Download?ApiKey=secret-token', 'browser original');
        return source.download({ itemId: 'film', mode: 'original' }, host);
    }).then(result => {
        check(result.pick.variants.length === 2 && session === 0, 'only identified editions go into the picker before encoding');
        return source.download({ itemId: 'film', mode: 'original', variantId: 'theatrical' }, host);
    }).then(result => {
        check(result.url.indexOf('static=true') >= 0 && result.url.indexOf('MediaSourceId=theatrical') >= 0
            && result.container === 'mkv' && result.size === 6000000 && result.runtimeTicks === '100000000' && !result.cleanup,
            'original plan retains exact selected file, size and container without a playback session');
        return source.download(args, host);
    }).then(result => {
        first = result;
        check(result.url.indexOf('/stream.mp4?') > 0 && !result.url.includes('secret-token') && !result.url.includes('private-secret')
            && result.container === 'mp4' && result.url.includes('tag=hello%20world')
            && result.headers.Authorization.indexOf('secret-token') >= 0 && !result.size,
            'finite encoded plan uses header credentials and no invented byte size');
        return source.download(args, host);
    }).then(second => {
        check(second.cleanup.playSessionId !== first.cleanup.playSessionId, 'simultaneous downloads own independent server sessions');
        return source.downloadRelease({ cleanup: first.cleanup }, host);
    }).then(() => {
        const last = calls[calls.length - 1];
        check(last.method === 'DELETE' && last.path === '/Videos/ActiveEncodings'
            && last.url.indexOf('PlaySessionId=download-1') >= 0 && last.url.indexOf('DeviceId=device') >= 0
            && !calls.some(call => call.path.indexOf('/Sessions/Playing') === 0),
            'cleanup targets only the generated session and never alters playback reporting');
        return fails(() => source.downloadRelease({ cleanup: { userId: 'other', deviceId: 'device', playSessionId: 'download-2' } }, host),
            'invalid_download_cleanup');
    }).then(() => fails(() => source.download(Object.assign({}, args, { variantId: 'missing' }), host), 'selected_variant_unavailable'))
        .then(() => {
            let sequence = Promise.resolve();
            for (const mode of ['hls', 'copy', 'cross-origin', 'static', 'duplicate', 'malformed', 'missing-source', 'bad-session']) {
                sequence = sequence.then(() => {
                    urlMode = mode;
                    cleanupStatus = mode === 'missing-source' ? 503 : 200;
                    return fails(() => source.download(args, host),
                        mode === 'cross-origin' ? 'cross_origin_stream' : 'download_transcode_unavailable');
                }).then(() => {
                    const call = calls[calls.length - 1];
                    check(mode === 'bad-session' ? call.path === '/Items/film/PlaybackInfo'
                        : call.path === '/Videos/ActiveEncodings' && call.url.includes('PlaySessionId=download-' + session),
                    'rejected negotiated output cleans up only its valid session, even if cleanup itself fails');
                });
            }
            return sequence;
        }).then(() => {
            urlMode = 'http';
            parts = [{ Id: 'second-part' }];
            return fails(() => source.download(args, host), 'download_requires_single_file');
        }).then(() => {
            parts = [];
            sources = [Object.assign(file('theatrical'), { RequiresOpening: true })];
            return fails(() => source.download(args, host), 'download_requires_single_file');
        }).then(() => {
            sources = [Object.assign(file('theatrical'), { RunTimeTicks: '1e7' })];
            return fails(() => source.download(args, host), 'download_requires_single_file');
        }).then(() => {
            sources = [Object.assign(file('theatrical'), { MediaStreams: [null, { Type: 'Video', Width: '1920', Height: 1080 }] })];
            return fails(() => source.download(args, host), 'download_quality_unavailable');
        }).then(() => {
            sources = [file('theatrical')];
            calls.length = 0;
            return source.download({ itemId: 'song', mode: 'original' }, host);
        }).then(result => {
            check(result.url === base + '/Audio/song/stream?static=true&MediaSourceId=song' && result.container === 'flac'
                && result.size === 9000000 && result.runtimeTicks === '2400000000' && !result.cleanup
                && result.headers.Authorization.includes('secret-token'), 'a song is its own file, signed in by header');
            check(!calls.some(call => call.path.startsWith('/Videos/')), 'a song has no further parts to ask for');
            policy.EnableVideoPlaybackTranscoding = false;
            return source.download({ itemId: 'song', mode: 'transcoded', maxBitrate: 3000000, maxHeight: 720 }, host);
        }).then(result => {
            check(result.url.startsWith(base + '/Audio/song/stream.mp4?') && result.url.includes('static=false')
                && !result.url.includes('secret-token') && result.container === 'mp4' && result.runtimeTicks === '2400000000'
                && result.cleanup.playSessionId === 'song-session', 'a converted song is one finite file too');
            songUrl = '/Videos/song/stream.mp4';
            return fails(() => source.download({ itemId: 'song', mode: 'transcoded' }, host), 'download_transcode_unavailable');
        }).then(() => {
            policy.EnableAudioPlaybackTranscoding = false;
            return fails(() => source.download({ itemId: 'song', mode: 'transcoded' }, host), 'download_transcode_forbidden');
        }).then(() => {
            policy.EnableVideoPlaybackTranscoding = policy.EnableAudioPlaybackTranscoding = true;
            songFlags = { CanDownload: false };
            return fails(() => source.download({ itemId: 'song', mode: 'original' }, host), 'download_unavailable');
        }).then(() => {
            songFlags = {};
            policy.EnableContentDownloading = false;
            return fails(() => source.browserDownload(args, host), 'download_forbidden');
        }).then(() => {
            return fails(() => source.download(args, host), 'download_forbidden');
        }).then(() => {
            return fails(() => source.download({ itemId: 'song', mode: 'original' }, host), 'download_forbidden');
        }).then(() => {
            policy.EnableContentDownloading = true;
            policy.EnableVideoPlaybackTranscoding = false;
            return fails(() => source.download(args, host), 'download_transcode_forbidden');
        }).then(() => {
            check(JSON.stringify(logs).indexOf('secret-token') < 0 && !logs.some(log => log.fields && log.fields.url),
                'operation diagnostics never contain credentials or stream URLs');
        });
}
