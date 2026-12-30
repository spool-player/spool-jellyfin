// SPDX-License-Identifier: MPL-2.0
// Downloads deliberately negotiate HTTP progressive output, never playback HLS.
import { deviceProfile } from './profile.mjs';
import { id, mediaSources, mediaStreams, ticks } from './items.mjs';
import { mediaUrl } from './urls.mjs';

function fileSizeLabel(value) {
    const bytes = Number(value);
    if (!Number.isSafeInteger(bytes) || bytes <= 0)
        return '';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let size = bytes;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
        size /= 1024;
        ++unit;
    }
    return size.toFixed(unit > 0 && size < 10 ? 1 : 0) + ' ' + units[unit];
}

function editionChoice(source, index) {
    const video = mediaStreams(source.MediaStreams).find(stream => stream.Type === 'Video') || {};
    // Same-named editions can share a resolution. Show enough of the actual
    // file to distinguish them, without exposing its directory on the server.
    const filename = source.Protocol === 'File' ? String(source.Path || '').split(/[\\/]/).pop() : '';
    const label = source.Name || filename || 'Edition ' + (index + 1);
    const size = fileSizeLabel(source.Size);
    const detail = [
        video.Height > 0 ? video.Height + (video.IsInterlaced ? 'i' : 'p') : '',
        typeof video.Codec === 'string' ? video.Codec.toUpperCase() : '',
        video.VideoRange === 'HDR' ? 'HDR' : '',
        typeof source.Container === 'string' ? source.Container.toUpperCase() : '',
        size ? 'Original size: ' + size : '',
        filename !== label ? filename : ''
    ].filter(Boolean).join(' · ');
    return { id: source.Id, label: label, detail: detail };
}

export function createDownloads(options) {
    const { request, userRecord, routes, userId, device, server, authorization, query, segment } = options;
    const headers = () => ({ Authorization: authorization() });
    const validSession = value => typeof value === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(value);
    const mediaIdentity = value => /^[a-f0-9]{32}$|^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
        ? value.replace(/-/g, '').toLowerCase() : value;

    function progressiveUrl(value, itemId, sourceId, sessionId, audio) {
        let url;
        try {
            url = mediaUrl(value, server);
        } catch (error) {
            if (error.message === 'cross_origin_stream')
                throw error;
            throw new Error('download_transcode_unavailable');
        }
        const match = url.path.startsWith(server + '/')
            && /^\/(Videos|Audio)\/([^/?]+)\/stream\.mp4$/i.exec(url.path.slice(server.length));
        if (!match || (match[1].toLowerCase() === 'audio') !== audio
            || mediaIdentity(decodeURIComponent(match[2])) !== mediaIdentity(itemId))
            throw new Error('download_transcode_unavailable');
        const parameters = Object.create(null);
        for (const { key, value } of url.parameters) {
            if (Object.prototype.hasOwnProperty.call(parameters, key))
                throw new Error('download_transcode_unavailable');
            parameters[key] = value;
        }
        if (parameters.mediasourceid !== sourceId || parameters.playsessionid !== sessionId
            || !audio && !/^h264$/i.test(parameters.videocodec) || !/^aac$/i.test(parameters.audiocodec)
            || /^true$/i.test(parameters.static) || parameters.starttimeticks && parameters.starttimeticks !== '0')
            throw new Error('download_transcode_unavailable');
        Object.assign(parameters, { static: false, deviceid: device.id || 'spool', playsessionid: sessionId,
            allowvideostreamcopy: false, allowaudiostreamcopy: false, enableautostreamcopy: false });
        return server + (audio ? '/Audio/' : '/Videos/') + segment(itemId) + '/stream.mp4?' + query(parameters);
    }

    function release(cleanup, host) {
        if (!cleanup || cleanup.userId !== userId || cleanup.deviceId !== (device.id || 'spool')
            || !validSession(cleanup.playSessionId))
            throw new Error('invalid_download_cleanup');
        return request(host, 'DELETE', '/Videos/ActiveEncodings', {
            DeviceId: cleanup.deviceId, PlaySessionId: cleanup.playSessionId
        }).then(() => {
            host.log('debug', 'Jellyfin download encoding released');
            return {};
        });
    }

    function download(args, host, browser) {
        if (args.mode !== 'original' && args.mode !== 'transcoded')
            throw new Error('invalid_download_mode');
        const itemPath = segment(args.itemId);
        if (args.variantId !== undefined && !id(args.variantId))
            throw new Error('selected_variant_unavailable');
        for (const key of ['maxBitrate', 'maxHeight']) {
            if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || args[key] <= 0))
                throw new Error('invalid_download_quality');
        }
        if (host.isLogEnabled('trace'))
            host.log('trace', 'Jellyfin download negotiation', { mode: args.mode,
                selectedVariant: Boolean(args.variantId), maxBitrate: args.maxBitrate || 0, maxHeight: args.maxHeight || 0 });
        return Promise.all([
            request(host, 'GET', userRecord()),
            routes.request(host, 'GET', '/Items/' + itemPath, { Fields: 'MediaSources' })
        ]).then(([user, raw]) => {
            const policy = user.Policy || {};
            if (policy.EnableContentDownloading !== true)
                throw new Error('download_forbidden');
            if (browser) {
                if (raw.CanDownload === false || !['Video', 'Audio'].includes(raw.MediaType) || raw.IsFolder
                    || raw.IsVirtualItem || raw.LocationType === 'Virtual' || raw.PartCount > 1
                    || !mediaSources(raw.MediaSources).some(source => source.Protocol === 'File'
                        && !source.IsRemote && !source.IsInfiniteStream && !source.LiveStreamId))
                    throw new Error('download_unavailable');
                // Jellyfin 10.11 and later refuse `api_key` where legacy sign-in is off; every version reads `ApiKey`.
                return { url: server + '/Items/' + itemPath + '/Download?' + query({ ApiKey: options.token }), signedIn: true };
            }
            const audio = raw.MediaType === 'Audio';
            if (raw.CanDownload === false || !audio && raw.MediaType !== 'Video' || raw.IsFolder || raw.IsVirtualItem || raw.LocationType === 'Virtual')
                throw new Error('download_unavailable');
            if (args.mode === 'transcoded' && (policy.EnableMediaPlayback === false
                || !audio && policy.EnableVideoPlaybackTranscoding !== true || policy.EnableAudioPlaybackTranscoding !== true))
                throw new Error('download_transcode_forbidden');
            const sources = mediaSources(raw.MediaSources);
            if (!args.variantId && sources.length > 1)
                return { pick: { kind: 'downloadVariant', itemId: args.itemId, mode: args.mode,
                    variants: sources.map(editionChoice) } };
            const source = args.variantId ? sources.find(row => row.Id === args.variantId) : sources[0];
            if (!source)
                throw new Error('selected_variant_unavailable');
            const container = typeof source.Container === 'string' ? source.Container.toLowerCase() : '';
            const runtime = ticks(source.RunTimeTicks);
            if (source.Protocol !== 'File' || source.IsRemote || source.RequiresOpening || source.RequiresClosing
                || source.LiveStreamId || source.IsInfiniteStream || !audio && source.VideoType !== 'VideoFile'
                || !/^[a-z0-9]{1,12}$/.test(container) || runtime === undefined || runtime === '0' || raw.PartCount > 1)
                throw new Error('download_requires_single_file');
            const original = () => {
                host.log('debug', 'Jellyfin original download ready');
                return { url: server + (audio ? '/Audio/' : '/Videos/') + itemPath + '/stream?' + query({
                    static: true, MediaSourceId: source.Id }), container: container, headers: headers(), runtimeTicks: runtime,
                    size: Number.isSafeInteger(source.Size) && source.Size > 0 ? source.Size : undefined };
            };
            // Only a video has further parts.
            return (audio ? Promise.resolve({ Items: [] })
                : request(host, 'GET', '/Videos/' + segment(source.Id) + '/AdditionalParts', { UserId: userId }))
                .then(parts => {
                    if (!Array.isArray(parts.Items) || parts.Items.length)
                        throw new Error('download_requires_single_file');
                    if (args.mode === 'original')
                        return original();
                    const context = { maxBitrate: args.maxBitrate || 8000000, maxHeight: args.maxHeight || 0 };
                    const profile = deviceProfile(context, false);
                    if (context.maxHeight && !audio) {
                        const video = mediaStreams(source.MediaStreams).find(row => row.Type === 'Video');
                        if (!video || !Number.isSafeInteger(video.Width) || video.Width <= 0
                            || !Number.isSafeInteger(video.Height) || video.Height <= 0)
                            throw new Error('download_quality_unavailable');
                        // Jellyfin's ResolutionNormalizer drops a height-only ceiling when
                        // choosing a bitrate preset. Pair it with the source-aspect width.
                        const width = Math.max(2, Math.floor(video.Width * Math.min(context.maxHeight / video.Height, 1) / 2) * 2);
                        profile.CodecProfiles[0].Conditions.push({
                            Condition: 'LessThanEqual', Property: 'Width', Value: String(width), IsRequired: true
                        });
                    }
                    profile.Name = 'Spool download';
                    profile.DirectPlayProfiles = [];
                    profile.TranscodingProfiles = [{ Type: audio ? 'Audio' : 'Video', Container: 'mp4', Protocol: 'http',
                        Context: 'Streaming', VideoCodec: audio ? undefined : 'h264', AudioCodec: 'aac', MaxAudioChannels: '2' }];
                    profile.SubtitleProfiles = [];
                    return request(host, 'POST', '/Items/' + itemPath + '/PlaybackInfo', {}, {
                        UserId: userId, MediaSourceId: source.Id, StartTimeTicks: 0, MaxStreamingBitrate: profile.MaxStreamingBitrate,
                        DeviceProfile: profile, EnableDirectPlay: false, EnableDirectStream: false, EnableTranscoding: true,
                        AllowVideoStreamCopy: false, AllowAudioStreamCopy: false, AutoOpenLiveStream: false,
                        SubtitleStreamIndex: -1
                    }).then(info => {
                        const cleanup = { userId: userId, deviceId: device.id || 'spool', playSessionId: info.PlaySessionId };
                        const negotiated = mediaSources(info.MediaSources).find(row => row.Id === source.Id);
                        let url;
                        try {
                            if (info.ErrorCode || !negotiated || negotiated.SupportsTranscoding !== true || !validSession(info.PlaySessionId))
                                throw new Error('download_transcode_unavailable');
                            url = progressiveUrl(negotiated.TranscodingUrl, args.itemId, source.Id, info.PlaySessionId, audio);
                        } catch (error) {
                            if (!validSession(info.PlaySessionId))
                                throw error;
                            return release(cleanup, host).then(() => { throw error; }, () => { throw error; });
                        }
                        host.log('debug', 'Jellyfin progressive download ready', { protocol: 'http', container: 'mp4' });
                        return { url: url, container: 'mp4', headers: headers(), runtimeTicks: runtime, cleanup: cleanup };
                    });
                });
        });
    }

    return { download: download, downloadRelease: (args, host) => release(args.cleanup, host) };
}
