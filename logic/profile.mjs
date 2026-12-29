// SPDX-License-Identifier: MPL-2.0
// The DeviceProfile Jellyfin negotiates playback against, built from what
// Spool reports this device decodes and the ceiling the viewer chose.
import { array } from './items.mjs';

const hlsPreference = ['hevc', 'h264', 'av1', 'vp9'];
const subtitleFormats = ['srt', 'ass', 'ssa', 'vtt', 'pgssub', 'dvdsub'];
const ceiling = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const videoCodecs = context => array(context.videoCodecs).filter(codec => typeof codec === 'string')
    .map(codec => codec.trim().toLowerCase()).filter(codec => /^[a-z0-9_]+$/.test(codec));

export function canDecodeVideo(context, codec) {
    return !context.restrictVideoCodecs || typeof codec === 'string' && videoCodecs(context).includes(codec.trim().toLowerCase());
}

export function maxBitrate(context, inLocalNetwork) {
    return Math.min(ceiling(context.maxBitrate) || (context.unlimitedLocalNetwork && inLocalNetwork ? 1000000000 : 0)
        || ceiling(context.preferredMaxBitrate) || ceiling(context.measuredBitrate) || 120000000, 1000000000);
}

export function maxHeight(context) {
    return ceiling(context.maxHeight) || ceiling(context.preferredMaxHeight);
}

export function deviceProfile(context, inLocalNetwork) {
    const bitrate = maxBitrate(context, inLocalNetwork);
    const height = maxHeight(context);
    const codecs = videoCodecs(context);
    const restrict = Boolean(context.restrictVideoCodecs);
    // mpv decodes every audio format itself, so only the bitrate can force audio conversion.
    const directPlay = [{ Type: 'Audio' }];
    if (!restrict)
        directPlay.unshift({ Type: 'Video' });
    else if (codecs.length > 0)
        directPlay.unshift({ Type: 'Video', VideoCodec: codecs.join(',') });
    const output = restrict ? hlsPreference.filter(c => codecs.indexOf(c) >= 0) : hlsPreference;
    return {
        Name: 'Spool',
        MaxStreamingBitrate: bitrate,
        MaxStaticBitrate: bitrate,
        MusicStreamingTranscodingBitrate: Math.min(bitrate, 320000),
        DirectPlayProfiles: directPlay,
        TranscodingProfiles: (output.length ? [{
            Type: 'Video', Container: 'mp4', Protocol: 'hls', Context: 'Streaming',
            AudioCodec: 'aac,ac3,eac3,mp3,flac,opus,dts,truehd', VideoCodec: output.join(','),
            MaxAudioChannels: '6', MinSegments: 2, BreakOnNonKeyFrames: false
        }] : []).concat([
            { Type: 'Audio', Container: 'ts', Protocol: 'hls', Context: 'Streaming', AudioCodec: 'aac' },
            { Type: 'Audio', Container: 'mp3', Protocol: 'http', Context: 'Streaming', AudioCodec: 'mp3' }
        ]),
        ContainerProfiles: [],
        // Missing dimensions must not silently defeat an explicit height ceiling.
        CodecProfiles: height > 0 ? [{ Type: 'Video', Conditions: [{
            Condition: 'LessThanEqual', Property: 'Height', Value: String(height), IsRequired: true
        }] }] : [],
        // Qt's engine has no Array.prototype.flatMap.
        // Broadcast subtitles only play from the file itself; a conversion draws them.
        SubtitleProfiles: [].concat(...subtitleFormats.map(f => [{ Format: f, Method: 'Embed' },
            { Format: f, Method: 'External' }]), { Format: 'dvbsub', Method: 'Embed' }),
        ResponseProfiles: []
    };
}

export function canCopySource(source, tracks, context, inLocalNetwork) {
    if (source.Bitrate > maxBitrate(context, inLocalNetwork))
        return false;
    const height = maxHeight(context);
    if (!height && !context.restrictVideoCodecs)
        return true;
    const video = tracks.filter(track => track.Type === 'Video');
    if (!video.length)
        return tracks.some(track => track.Type === 'Audio');
    return video.every(track => (!height || Number.isSafeInteger(track.Height) && track.Height > 0 && track.Height <= height)
        && canDecodeVideo(context, track.Codec));
}
