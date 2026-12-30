// SPDX-License-Identifier: MPL-2.0
// Jellyfin for Spool: one source per signed-in user.

import { array, collectionTypes, detailFields, fields, hasStreamIndex, id, item as mapItem, mediaSources,
    mediaStreams, object, page as mapPage, segments, stream, ticks, time, trickplay } from './items.mjs';
import { canCopySource, canDecodeVideo, deviceProfile, maxBitrate } from './profile.mjs';
import { connect, repeatModes } from './events.mjs';
import { discoveryAddress, normalizeServer, serverCandidates } from './discovery.mjs';
import { tickInteger, wireJson } from './wire.mjs';
import { createCatalogue } from './catalogue.mjs';
import { createRoutes, currentRoutes, readCurrent } from './routes.mjs';
import { createSettings } from './settings.mjs';
import { createShuffle } from './shuffle.mjs';
import { createRemote } from './remote.mjs';
import { createDownloads } from './downloads.mjs';
import { createLiveTv } from './livetv.mjs';
import { mediaHref, mediaUrl } from './urls.mjs';

const remoteCommands = ['MoveUp', 'MoveDown', 'MoveLeft', 'MoveRight', 'PageUp', 'PageDown', 'PreviousLetter',
    'NextLetter', 'Select', 'Back', 'SendKey', 'SendString', 'VolumeUp', 'VolumeDown', 'Mute', 'Unmute',
    'ToggleMute', 'SetVolume', 'SetAudioStreamIndex', 'SetSubtitleStreamIndex', 'ToggleOsd', 'ToggleOsdMenu',
    'ToggleContextMenu', 'ToggleStats', 'ToggleFullscreen', 'GoHome', 'GoToSettings', 'GoToSearch',
    'DisplayContent', 'DisplayMessage', 'SetRepeatMode', 'SetShuffleQueue', 'SetPlaybackOrder',
    'SetMaxStreamingBitrate', 'Play', 'ChannelUp', 'ChannelDown', 'Guide'];

// sdk BrowseFilters keys this server takes as they are (its query names are
// case-insensitive); lists of names are joined with |, the rest with commas.
const browseFilters = ['filters', 'genres', 'officialRatings', 'tags', 'years', 'studioIds', 'seriesStatus',
    'videoTypes', 'includeItemTypes', 'isHd', 'is4K', 'is3D', 'hasSubtitles', 'hasTrailer', 'hasSpecialFeature',
    'hasThemeSong', 'hasThemeVideo', 'isMissing', 'isUnaired'];
const pipeLists = ['genres', 'officialRatings', 'tags', 'studioIds'];
const audioIndex = value => Number.isInteger(value) && value >= 0 && value <= 2147483647 ? value : undefined;
const subtitleIndex = value => value === -1 ? -1 : audioIndex(value);

const conversionTypes = [
    [/^Video(Codec|CodecTag|Profile|Level|BitDepth|Framerate)NotSupported$/, 'videoCodec'],
    [/^Audio(Codec|Profile|SampleRate|BitDepth)NotSupported$/, 'audioCodec'],
    [/^(ContainerBitrateExceedsLimit|(Video|Audio)BitrateNotSupported)$/, 'bitrateLimit'],
    [/^ContainerNotSupported$/, 'container'], [/^VideoResolutionNotSupported$/, 'resolution'],
    [/^SubtitleCodecNotSupported$/, 'subtitlesBurnedIn'], [/^AudioChannelsNotSupported$/, 'audioChannels'],
    [/^VideoRangeTypeNotSupported$/, 'hdrFormat']
];

function conversionReasons(parameters, args, local) {
    const limits = new Set();
    const reasons = new Set();
    for (const { key, value } of parameters) {
        if (key !== 'transcodereasons')
            continue;
        for (const name of value.split(',').map(s => s.trim()).filter(Boolean)) {
            const match = conversionTypes.find(([pattern]) => pattern.test(name));
            const reason = match ? match[1] : 'other';
            const chosen = reason === 'resolution' && (args.maxHeight || args.preferredMaxHeight)
                || reason === 'bitrateLimit' && (args.maxBitrate || (!local && args.preferredMaxBitrate));
            (chosen ? limits : reasons).add(reason);
        }
    }
    return limits.size || reasons.size ? [...limits, ...reasons] : undefined;
}

// PlaybackInfo is the authority for the selected edition, not catalogue details.
function playbackMetadata(media, tracks, direct) {
    const integer = (value, max) => typeof value === 'number' && Number.isInteger(value)
        && value >= 0 && value <= max ? value : undefined;
    const positive = value => {
        if (typeof value === 'number')
            return Number.isSafeInteger(value) && value > 0 ? value : undefined;
        const digits = ticks(value);
        return digits === '0' ? undefined : digits;
    };
    const video = tracks.find(s => s.Type === 'Video') || {};
    const bitrate = integer(media.Bitrate, 1e12) || undefined;
    const width = integer(video.Width, 2147483647);
    const height = integer(video.Height, 2147483647);
    const sizeBytes = positive(media.Size);
    const runtimeTicks = positive(media.RunTimeTicks);
    const source = bitrate !== undefined || width !== undefined || height !== undefined
        || sizeBytes !== undefined || runtimeTicks !== undefined
        ? { bitrate: bitrate === undefined ? 0 : bitrate, width: width === undefined ? 0 : width,
            height: height === undefined ? 0 : height, sizeBytes: sizeBytes, runtimeTicks: runtimeTicks } : undefined;
    // Negotiated URLs and quality ceilings do not describe actual output bytes.
    const delivery = direct && (bitrate !== undefined || sizeBytes !== undefined || runtimeTicks !== undefined)
        ? { bitrate: bitrate, sizeBytes: sizeBytes, runtimeTicks: runtimeTicks } : undefined;
    return { source: source, delivery: delivery };
}

function quoted(value) {
    return String(value || '').replace(/["\\\u0000-\u001f\u007f]/g, '');
}

function query(values) {
    return Object.keys(values).filter(key => values[key] !== undefined && values[key] !== null && values[key] !== '')
        .map(key => encodeURIComponent(key) + '=' + encodeURIComponent(String(values[key]))).join('&');
}

// Subtitle requests reuse the resolved stream's account headers. A server may
// extract an embedded track or return a sidecar; neither is inside the video
// file. Never send those headers to a foreign subtitle origin.
function subtitleUrl(value, server) {
    try {
        return mediaHref(mediaUrl(value, server));
    } catch (error) {
        return undefined;
    }
}

function segment(value) {
    if (!id(value))
        throw new Error('missing_id');
    return encodeURIComponent(value);
}

function start(args) {
    // A seekable listing may be asked for any row instead of continued.
    if (args.offset !== undefined && args.offset !== null && !args.cursor) {
        if (!Number.isSafeInteger(args.offset) || args.offset < 0)
            throw new Error('invalid_cursor');
        return args.offset;
    }
    const cursor = args.cursor === undefined || args.cursor === null || args.cursor === '' ? '0' : String(args.cursor);
    if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))
        throw new Error('invalid_cursor');
    return Number(cursor);
}

export { normalizeServer };

const transportErrors = ['network_error', 'operation_timeout', 'request_denied', 'method_denied',
    'request_limit', 'response_limit', 'header_denied', 'unsupported_capability', 'action_cancelled', 'cancelled'];

function transportError(error) {
    const message = typeof error === 'string' ? error : error && error.message;
    return new Error(transportErrors.includes(message) ? message : 'network_error');
}

// The tracks a converted stream has: its address tells the server's encoder.
// A subtitle is left out of it when none is drawn or embedded.
function sentTracks(parameters) {
    const index = entries => entries.length === 1 && /^\d+$/.test(entries[0].value)
        ? audioIndex(Number(entries[0].value)) : undefined;
    const audio = index(parameters.filter(parameter => parameter.key === 'audiostreamindex'));
    const subtitles = parameters.filter(parameter => parameter.key === 'subtitlestreamindex');
    const off = subtitles.length === 1 && subtitles[0].value === '-1' || !subtitles.length && audio !== undefined;
    return { audio, subtitle: off ? -1 : index(subtitles) };
}

export function createSource(configuration, sourceHost) {
    const server = configuration.server ? normalizeServer(configuration.server) : '';
    const device = sourceHost.device || {};
    const token = configuration.token || '';
    const userId = configuration.userId || '';

    const declared = ["search", "searchItemTypes", "browserDownload", "userState", "reporting", "segments", "streamQuality", "trickplay", "discovery", "groupPlayback", "remoteControl", "downloads", "downloadTranscode", "artworkOwners", "speedTest", "suggestions", "itemActions", "collectionEditing", "playbackQueueReporting", "playbackPreferences", "settingsStorage", "remoteTargets", "liveTv"];
    const capabilities = {};
    for (const id of declared) {
        if (sourceHost.capabilities && sourceHost.capabilities[id] === true)
            capabilities[id] = true;
    }
    Object.freeze(capabilities);
    const features = Object.freeze({ artworkOwners: capabilities['artworkOwners'] === true });
    const item = raw => mapItem(raw, features);
    const page = (result, first, limit, positional) => mapPage(result, first, limit, features, positional);
    // The account's own user record, the same on every version; the user's
    // other routes go through `routes`, which picks this server's form.
    const userRecord = () => '/Users/' + segment(userId);
    const routes = createRoutes({ request, segment, userId, sourceHost });

    const catalogue = createCatalogue({ request, list, userRecord, routes, segment, capabilities, userId });
    const settings = createSettings({ request, userRecord, routes, capabilities, userId });
    const downloads = createDownloads({ request, userRecord, routes, userId, device, server, token, authorization, query, segment });
    const remote = createRemote({ request, routes, item, userId, device, capabilities, server, trickplay,
        authorization, emit: sourceHost.emit });
    // The server counts accepted starts. A dated mark would count the same play again.
    const countedStarts = new Set();
    const liveTv = createLiveTv({ request, userRecord, userId, page });

    // Live TV is offered once the server shows this user a channel, and
    // checked again whenever the user's policy changes.
    let liveOffered = false;
    function offers() {
        const current = Object.assign({}, capabilities);
        delete current.liveTv;
        if (liveOffered)
            current.liveTv = true;
        return current;
    }
    let liveCheck = 0;
    function refreshLiveTv() {
        if (capabilities['liveTv'] !== true || !server || !token || !userId)
            return;
        const check = ++liveCheck;
        function probe(wait) {
            if (check !== liveCheck)
                return;
            liveTv.available(sourceHost).then(available => {
                if (check !== liveCheck || available === liveOffered)
                    return;
                liveOffered = available;
                sourceHost.emit('capabilitiesChanged', { capabilities: offers() });
            }, () => {
                if (check === liveCheck && wait <= 16000 && sourceHost.delay)
                    sourceHost.delay(wait).then(() => probe(wait * 2), () => {});
            });
        }
        probe(2000);
    }

    function authorization(overrideToken) {
        const value = overrideToken === undefined ? token : overrideToken;
        return 'MediaBrowser Client="Spool", Device="' + quoted(device.name || 'Spool') + '", DeviceId="'
            + quoted(device.id || 'spool') + '", Version="' + quoted(device.version || '0') + '"'
            + (value ? ', Token="' + quoted(value) + '"' : '');
    }

    function playbackStream(raw) {
        const result = stream(raw);
        if (raw.Type === 'Subtitle' && result.external)
            result.url = subtitleUrl(raw.DeliveryUrl, server);
        return result;
    }

    // `base` lets sign-in talk to a server before the account exists.
    function request(host, method, path, parameters, body, base, clock) {
        const suffix = query(parameters || {});
        const options = {
            method: method,
            headers: { Authorization: authorization(base ? '' : undefined), 'Content-Type': 'application/json',
                Accept: 'application/json' },
            body: body === undefined ? '' : wireJson(body)
        };
        let pending;
        try {
            pending = host.http((base || server) + path + (suffix ? '?' + suffix : ''), options);
        } catch (error) {
            return Promise.reject(transportError(error));
        }
        return Promise.resolve(pending).then(response => {
            if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599)
                throw new Error('network_error');
            if (clock) {
                clock.now = time(response.headers && response.headers.date);
                clock.receivedAt = response.receivedAt;
            }
            if (response.status < 200 || response.status >= 300) {
                if (response.status === 401 || response.status === 403)
                    catalogue.invalidate();
                host.log('warn', 'Jellyfin request rejected', { status: response.status, method: method });
                const error = new Error('http_' + response.status);
                if (response.location && [301, 302, 307, 308].includes(response.status))
                    error.redirect = response.location;
                throw error;
            }
            if (response.body === '' || response.body === undefined)
                return {};
            try {
                if (typeof response.body !== 'string')
                    throw new Error('invalid_response');
                const decoded = JSON.parse(response.body);
                return decoded === null ? {} : decoded;
            } catch (error) {
                throw new Error('invalid_response');
            }
        }, error => { throw transportError(error); });
    }

    function list(host, path, args, parameters, positional) {
        const first = start(args);
        const limit = Math.min(Math.max(Number.isSafeInteger(args.limit) ? args.limit || 72 : 72, 1), parameters && parameters.SearchTerm !== undefined ? 301 : 100);
        const values = Object.assign({ UserId: userId, Fields: fields, EnableImageTypes: 'Primary,Backdrop,Logo,Thumb',
            ImageTypeLimit: 1, EnableUserData: true }, parameters || {}, { StartIndex: first, Limit: limit });
        return routes.request(host, 'GET', path, values).then(result => page(result, first, limit, positional));
    }

    const shuffle = createShuffle((start, limit, parameters) => routes.request(sourceHost, 'GET', '/Items',
        Object.assign({ UserId: userId }, parameters, { SortBy: 'SortName', SortOrder: 'Ascending', Fields: '',
            EnableImages: false, EnableUserData: false, EnableTotalRecordCount: true, StartIndex: start, Limit: limit })));

    function shuffledItems(host, args, parameters) {
        return shuffle(args, parameters).then(part => {
            const found = part.ids.length ? list(host, '/Items', { limit: part.ids.length }, { Ids: part.ids.join(',') })
                : Promise.resolve({ items: [] });
            return found.then(page => {
                const rows = new Map(page.items.map(row => [row.id, row]));
                const items = part.ids.map(key => rows.get(key)).filter(Boolean);
                // Spool may ask for any row only of the order it named.
                return { items: items, total: part.total, cursor: part.cursor, exhausted: part.cursor === null,
                    seed: args.seed, seekable: Boolean(args.seed) && items.length === part.ids.length };
            });
        });
    }

    // An artist may exist only in song tags. Walk albums first, then
    // tracks, with a separate server offset for each query.
    function artistItems(host, args) {
        function songs(cursor, all) {
            const filter = all ? { ArtistIds: args.parentId } : { ContributingArtistIds: args.parentId };
            return list(host, '/Items', { limit: args.limit, cursor: cursor },
                Object.assign(filter, { Recursive: true, IncludeItemTypes: 'Audio',
                    SortBy: 'Album,ParentIndexNumber,IndexNumber,SortName' })).then(page => {
                page.total = null;
                if (!page.exhausted)
                    page.cursor = (all ? 'all-songs:' : 'songs:') + page.cursor;
                return page;
            });
        }
        if (typeof args.cursor === 'string' && args.cursor.startsWith('songs:'))
            return songs(args.cursor.slice(6), false);
        if (typeof args.cursor === 'string' && args.cursor.startsWith('all-songs:'))
            return songs(args.cursor.slice(10), true);
        return list(host, '/Items', args,
            { Recursive: true, AlbumArtistIds: args.parentId, IncludeItemTypes: 'MusicAlbum', SortBy: 'SortName' }).then(page => {
            if (page.exhausted && !page.items.length)
                return songs('0', start(args) === 0);
            return { items: page.items, total: null, cursor: page.exhausted ? 'songs:0' : page.cursor, exhausted: false };
        });
    }

    function signIn(host, base, path, body) {
        return request(host, 'POST', path, {}, body, base).then(result => {
            if (typeof result.AccessToken !== 'string' || !result.AccessToken || !result.User || !id(result.User.Id))
                throw new Error('invalid_credentials');
            return request(host, 'GET', '/System/Info/Public', {}, undefined, base).then(info => {
                const serverId = id(result.ServerId) || id(info.Id) || base;
                const saved = configuration.setupAccount;
                if (configuration.setupContext && configuration.setupContext.purpose === 'reconnect'
                    && (!saved || saved.userId !== result.User.Id || (saved.serverId || saved.server) !== serverId))
                    throw new Error('account_mismatch');
                host.emit('configuration', { server: base, userId: result.User.Id, token: result.AccessToken,
                    userName: result.User.Name || '', serverId: serverId, serverName: info.ServerName || '' });
                return {
                    account: result.User.Id + '@' + serverId,
                    group: serverId,
                    label: result.User.Name || '',
                    detail: info.ServerName || base.replace(/^https?:\/\//, '')
                };
            });
        });
    }

    // Live updates, group playback and remote commands arrive here.
    let disconnect = null;
    if (server && token && sourceHost.socket) {
        const socketUrl = server.replace(/^http/i, 'ws') + '/socket?' + query({ api_key: token, deviceId: device.id });
        disconnect = connect(sourceHost, socketUrl, { Authorization: authorization() }, () => {
            catalogue.invalidate();
            refreshLiveTv();
        }, capabilities['remoteTargets'] === true);
        // Tell the server what this client can be asked to do.
        request(sourceHost, 'POST', '/Sessions/Capabilities/Full', {}, {
            PlayableMediaTypes: ['Video', 'Audio'], SupportedCommands: remoteCommands,
            SupportsMediaControl: true, SupportsPersistentIdentifier: true
        }).then(() => {}, () => {});
    }
    if (sourceHost.http)
        refreshLiveTv();

    function groupAction(host, path, body) {
        return request(host, 'POST', '/SyncPlay/' + path, {}, body || {}).then(() => ({}));
    }

    return {
        remoteTargets: remote.remoteTargets,
        remoteConnect: remote.remoteConnect,
        remoteState: remote.remoteState,
        remoteQueue: remote.remoteQueue,
        remoteCommand: remote.remoteCommand,
        remoteControls: remote.remoteControls,
        remoteControl: remote.remoteControl,
        describe: () => ({
            capabilities: offers(),
            artwork: server + '/Items/{itemId}/Images/{type}?tag={tag}&maxWidth={width}&quality={quality}&format={format}'
        }),

        // Sign-in. These run before the account exists, against `server`
        // given in the arguments, once the screen has allowed that origin.
        setupContext: () => ({
            server: configuration.setupAccount && configuration.setupAccount.server
                ? normalizeServer(configuration.setupAccount.server) : ''
        }),
        discover: (args, host) => host.discover({ port: 7359, message: 'who is JellyfinServer?', timeout: 1500 })
            .then(replies => {
                const servers = new Map();
                for (const reply of array(replies)) {
                    try {
                        const info = JSON.parse(reply.text);
                        if (id(info.Id) && typeof info.Address === 'string')
                            servers.set(info.Id, { id: info.Id, name: info.Name || info.Address,
                                address: discoveryAddress(info.Address, reply.address) });
                    } catch (error) {}
                }
                return { servers: Array.from(servers.values()) };
            }),
        serverCandidates: args => ({ servers: serverCandidates(args.server) }),
        probe: (args, host) => {
            const base = normalizeServer(args.server);
            return request(host, 'GET', '/System/Info/Public', {}, undefined, base).then(info => {
                if (!id(info.Id))
                    throw new Error('not_jellyfin');
                const users = request(host, 'GET', '/Users/Public', {}, undefined, base)
                    .then(rows => array(rows).filter(u => u && id(u.Id)).map(u => ({ id: u.Id, name: u.Name || '',
                        image: typeof u.PrimaryImageTag === 'string' && u.PrimaryImageTag
                            ? base + (currentRoutes(info.Version)
                                ? '/UserImage?' + query({ userId: u.Id, tag: u.PrimaryImageTag })
                                : '/Users/' + segment(u.Id) + '/Images/Primary?' + query({ tag: u.PrimaryImageTag, maxWidth: 160 }))
                            : '',
                        hasPassword: u.HasPassword !== false })), () => []);
                const quickConnect = request(host, 'GET', '/QuickConnect/Enabled', {}, undefined, base)
                    .then(enabled => ({ quickConnectEnabled: enabled === true, quickConnectAvailable: typeof enabled === 'boolean' }),
                        () => ({ quickConnectEnabled: false, quickConnectAvailable: false }));
                return Promise.all([users, quickConnect]).then(([publicUsers, availability]) => Object.assign({
                    server: base, id: info.Id, name: info.ServerName || '', version: info.Version || '',
                    users: publicUsers
                }, availability));
            }).catch(error => {
                if (args.reportRedirect && error.redirect)
                    return { redirect: error.redirect };
                throw error;
            });
        },
        authenticate: (args, host) => signIn(host, normalizeServer(args.server), '/Users/AuthenticateByName',
            { Username: args.username, Pw: args.password || '' }),
        quickConnectStart: (args, host) => {
            const base = normalizeServer(args.server);
            // 10.9 made Initiate a POST; older servers take only a GET.
            return readCurrent(request(host, 'GET', '/System/Info/Public', {}, undefined, base))
                .then(modern => request(host, modern ? 'POST' : 'GET', '/QuickConnect/Initiate', {}, undefined, base))
                .then(result => {
                    if (typeof result.Code !== 'string' || !result.Code || typeof result.Secret !== 'string' || !result.Secret)
                        throw new Error('invalid_response');
                    return { code: result.Code, secret: result.Secret };
                });
        },
        quickConnectPoll: (args, host) => {
            const base = normalizeServer(args.server);
            return request(host, 'GET', '/QuickConnect/Connect', { Secret: args.secret }, undefined, base).then(result => {
                if (result.Authenticated !== true)
                    return { authenticated: false };
                return signIn(host, base, '/Users/AuthenticateWithQuickConnect', { Secret: args.secret })
                    .then(account => ({ authenticated: true, account: account }));
            });
        },

        libraries: (args, host) => routes.request(host, 'GET', '/UserViews').then(result => ({
            items: array(result.Items).filter(row => row && id(row.Id)).map(row => ({ id: row.Id, title: row.Name || '',
                collectionType: row.CollectionType || '', posterTag: (row.ImageTags || {}).Primary || '' }))
        })),
        browse: (args, host) => {
            if (args.parentType === 'MusicArtist' && args.parentId)
                return artistItems(host, args);
            if (args.parentType === 'Playlist')
                return list(host, '/Playlists/' + segment(args.parentId) + '/Items', args, {}, true);
            // A collection's order is the server's, unless another is asked for.
            const ordered = args.parentType === 'BoxSet' && !args.sortBy;
            const filters = args.filters || {};
            const parameters = { ParentId: args.parentId, Recursive: args.recursive !== false,
                IncludeItemTypes: collectionTypes[args.collectionType], SortBy: args.sortBy || (ordered ? '' : 'SortName'),
                SortOrder: args.sortOrder || (ordered ? '' : 'Ascending'), Genres: args.genre, Studios: args.studio };
            for (const key of browseFilters) {
                const value = filters[key];
                if (value !== undefined && value !== null && value !== false)
                    parameters[key] = Array.isArray(value) ? value.join(pipeLists.indexOf(key) >= 0 ? '|' : ',') : value;
            }
            if (filters.specialEpisode)
                parameters.ParentIndexNumber = 0;
            if (filters.alphabet === '#')
                parameters.NameLessThan = 'A';
            else if (filters.alphabet)
                parameters.NameStartsWith = filters.alphabet;
            if (args.sortBy === 'Random')
                return shuffledItems(host, args, parameters);
            // Items are positional: Spool may fetch only the rows on screen.
            return list(host, '/Items', args, parameters, true);
        },
        items: (args, host) => {
            const ids = array(args.ids).filter(value => id(value) && !value.includes(','));
            return ids.length ? list(host, '/Items', args, { Ids: ids.join(',') }) : Promise.resolve(page([], 0, 1));
        },
        search: catalogue.search,
        suggestions: catalogue.suggestions,
        itemActions: catalogue.itemActions,
        collectionInfo: catalogue.collectionInfo,
        collectionEntries: catalogue.collectionEntries,
        collectionRemove: catalogue.collectionRemove,
        collectionMove: catalogue.collectionMove,
        preferencesRead: settings.preferencesRead,
        preferencesWrite: settings.preferencesWrite,
        dataInfo: settings.dataInfo,
        dataRead: settings.dataRead,
        dataWrite: settings.dataWrite,
        dataDelete: settings.dataDelete,
        details: (args, host) => routes.request(host, 'GET', '/Items/' + segment(args.itemId), { Fields: detailFields })
            .then(raw => ({ item: item(raw) })),
        seasons: (args, host) => list(host, '/Shows/' + segment(args.seriesId) + '/Seasons', args),
        episodes: (args, host) => list(host, '/Shows/' + segment(args.seriesId) + '/Episodes', args,
            { SeasonId: args.seasonId, Fields: fields + ',MediaSources' }),
        resume: (args, host) => list(host, '/UserItems/Resume', args, { MediaTypes: 'Video' }),
        // Match jellyfin-web: keep half-watched episodes in Continue Watching and drop abandoned shows after 365 days.
        nextUp: (args, host) => list(host, '/Shows/NextUp', args, {
            EnableResumable: false,
            NextUpDateCutoff: new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10)
        }),
        latest: (args, host) => {
            const limit = Math.min(Math.max(Number.isSafeInteger(args.limit) ? args.limit || 24 : 24, 1), 100);
            return routes.request(host, 'GET', '/Items/Latest', { ParentId: args.parentId, Limit: limit,
                Fields: fields, EnableUserData: true }).then(rows => {
                const result = page(rows, 0, limit);
                return { items: result.items.slice(0, limit), total: result.total, cursor: null, exhausted: true };
            });
        },
        similar: (args, host) => list(host, '/Items/' + segment(args.itemId) + '/Similar', args),
        relatedMedia: (args, host) => list(host,
            '/Items/' + segment(args.itemId) + '/' + (args.kind === 'trailers' ? 'LocalTrailers' : 'SpecialFeatures'), args),
        personItems: (args, host) => list(host, '/Items', args, { PersonIds: args.personId, Recursive: true,
            SortBy: 'PremiereDate,ProductionYear,SortName', SortOrder: 'Descending' }),
        filterOptions: (args, host) => request(host, 'GET', '/Items/Filters', { UserId: userId, ParentId: args.parentId,
            IncludeItemTypes: collectionTypes[args.collectionType] }).then(result => ({
            genres: array(result.Genres), years: array(result.Years), officialRatings: array(result.OfficialRatings),
            tags: array(result.Tags)
        })),
        speedTest: (args, host) => {
            if (capabilities['speedTest'] !== true)
                throw new Error('unsupported_capability');
            return host.speedTest({
                url: server + '/Playback/BitrateTest?size={bytes}&_={nonce}',
                headers: { Authorization: authorization() }
            });
        },
        browserDownload: (args, host) => downloads.download({ itemId: args.itemId, mode: 'original' }, host, true),
        download: downloads.download,
        downloadRelease: downloads.downloadRelease,

        channels: liveTv.channels,
        guide: liveTv.guide,
        onNow: liveTv.onNow,
        guideRange: liveTv.guideRange,

        resolve: (args, host) => {
            const itemId = segment(args.itemId);
            if (args.variantId !== undefined && !id(args.variantId))
                throw new Error('selected_variant_unavailable');
            const position = tickInteger(args.positionTicks);
            // Only the server knows whether this connection is on its local network.
            // An unavailable classification must not turn an unknown route into an unlimited one.
            const localNetwork = args.unlimitedLocalNetwork && !args.maxBitrate
                ? request(host, 'GET', '/System/Endpoint').then(
                    endpoint => endpoint.IsLocal === true || endpoint.IsInNetwork === true, () => false)
                : Promise.resolve(false);
            const playbackInfo = localNetwork.then(local => request(host, 'POST',
                '/Items/' + itemId + '/PlaybackInfo', { UserId: userId }, {
                    UserId: userId, MediaSourceId: args.variantId, StartTimeTicks: position,
                    MaxStreamingBitrate: maxBitrate(args, local), DeviceProfile: deviceProfile(args, local),
                    AudioStreamIndex: audioIndex(args.audioStreamIndex), SubtitleStreamIndex: subtitleIndex(args.subtitleStreamIndex),
                    EnableDirectPlay: !args.forceTranscode, EnableDirectStream: !args.forceTranscode,
                    EnableTranscoding: true, AutoOpenLiveStream: true,
                    AllowVideoStreamCopy: !args.forceTranscode, AllowAudioStreamCopy: true
                }));
            // Skip markers are useful without previews; sprite metadata is not.
            const details = args.videoPreviews
                ? routes.request(host, 'GET', '/Items/' + itemId, { Fields: 'Trickplay' })
                    .then(raw => raw.Id === args.itemId ? raw : null, () => null)
                : Promise.resolve(null);
            // Each version is an item with marks of its own; a server may have made them for the main one only.
            const marks = of => request(host, 'GET', '/MediaSegments/' + segment(of))
                .then(result => ({ of: of, found: segments(result) }), () => ({ found: [] }));
            const markers = args.variantId && args.variantId !== args.itemId
                ? marks(args.variantId).then(own => own.found.length ? own : marks(args.itemId)) : marks(args.itemId);
            return Promise.all([playbackInfo, details, markers, localNetwork]).then(([info, raw, skip, local]) => {
                const reject = error => liveTv.closeUnused(sourceHost.http ? sourceHost : host, info).then(() => { throw error; });
                if (!object(info) || info.ErrorCode)
                    return reject(new Error('playback_unavailable'));
                const sources = mediaSources(info.MediaSources);
                const source = args.variantId ? sources.find(s => s.Id === args.variantId) : sources[0];
                // Never swap in a different edition than the one asked for.
                if (!source)
                    return reject(new Error('selected_variant_unavailable'));
                let url;
                let playMethod;
                let reasons;
                let sent = {};
                const tracks = mediaStreams(source.MediaStreams);
                const copy = !args.forceTranscode && canCopySource(source, tracks, args, local);
                const playSessionId = id(info.PlaySessionId) || '';
                if (!playSessionId && source.RequiresClosing === true && id(source.LiveStreamId))
                    return reject(new Error('playback_unavailable'));
                if (copy && source.SupportsDirectPlay === true) {
                    url = server + '/Videos/' + itemId + '/stream?' + query({ static: true,
                        MediaSourceId: source.Id, DeviceId: device.id, PlaySessionId: playSessionId,
                        LiveStreamId: id(source.LiveStreamId) });
                    playMethod = 'DirectPlay';
                } else {
                    const remux = copy && source.SupportsDirectStream === true ? source.DirectStreamUrl : undefined;
                    const transcode = source.SupportsTranscoding === false ? undefined : source.TranscodingUrl;
                    const candidates = args.preferRemux ? [[remux, true], [transcode, false]] : [[transcode, false], [remux, true]];
                    let failure = new Error('selected_variant_unplayable');
                    for (const [candidate, directStream] of candidates) {
                        if (candidate === undefined || candidate === null || candidate === '')
                            continue;
                        try {
                            const negotiated = mediaUrl(candidate, server);
                            const videoCodecs = negotiated.parameters.filter(parameter => parameter.key === 'videocodec');
                            const codecs = videoCodecs.length
                                ? videoCodecs[0].value.toLowerCase().split(',').map(codec => codec.trim()).filter(Boolean) : [];
                            const videoCopy = codecs.includes('copy');
                            const staticFile = negotiated.parameters.some(parameter => parameter.key === 'static'
                                && parameter.value.toLowerCase() === 'true');
                            if (videoCodecs.length > 1 || !copy && (videoCopy || staticFile)
                                || codecs.some(codec => codec !== 'copy' && !canDecodeVideo(args, codec)))
                                throw new Error('selected_variant_unplayable');
                            url = mediaHref(negotiated, copy ? {} : { allowvideostreamcopy: false, enableautostreamcopy: false });
                            reasons = conversionReasons(negotiated.parameters, args, local);
                            playMethod = directStream || videoCopy ? 'DirectStream' : 'Transcode';
                            sent = sentTracks(negotiated.parameters);
                            break;
                        } catch (error) {
                            failure = error;
                        }
                    }
                    if (!url)
                        return reject(failure);
                }
                // A channel's source is an unending stream the server opened for this session.
                // Other sources the server opens on request (channel plugins, say) stay ordinary
                // videos: an opened stream alone does not make one live.
                const live = args.itemType === 'TvChannel' || source.IsInfiniteStream === true;
                if (live || source.RequiresClosing === true)
                    liveTv.opened(playSessionId, source, playMethod !== 'DirectPlay', live);
                const preview = args.videoPreviews && !live
                    ? trickplay(raw, source.Id, server, { Authorization: authorization() }) : undefined;
                if (host.isLogEnabled('trace'))
                    host.log('trace', 'Jellyfin playback preview availability',
                        { enabled: args.videoPreviews === true, available: Boolean(preview), playMethod: playMethod });
                const result = Object.assign({ url: url, headers: { Authorization: authorization() }, variantId: source.Id,
                    playSessionId: playSessionId, playMethod: playMethod, conversionReasons: reasons,
                    audioStreamIndex: sent.audio, subtitleStreamIndex: sent.subtitle,
                    container: typeof source.Container === 'string' ? source.Container.split(',')[0] : '',
                    streams: tracks.filter(hasStreamIndex).map(playbackStream),
                    segments: live ? [] : skip.found, segmentsVariantId: skip.of === source.Id ? source.Id : undefined,
                    trickplay: preview }, live ? { live: true }
                    : playbackMetadata(source, tracks, playMethod === 'DirectPlay'));
                // Seek on the complete HLS playlist. A progressive conversion
                // instead starts its own clock at the requested offset.
                if (playMethod === 'Transcode' && /\/Audio\//i.test(url.split('?')[0])) {
                    if (/\.m3u8(?:\?|$)/i.test(url))
                        result.url = url.replace(/([?&])StartTimeTicks=\d+/i, '$1StartTimeTicks=0');
                    else {
                        const start = /[?&]StartTimeTicks=(\d+)(?:&|$)/i.exec(url);
                        if (start) result.timelineOriginTicks = ticks(start[1]);
                    }
                }
                return liveTv.closeUnused(sourceHost.http ? sourceHost : host, info, source).then(() => result);
            });
        },
        segments: (args, host) => request(host, 'GET', '/MediaSegments/' + segment(args.itemId))
            .then(result => ({ segments: segments(result) })),
        report: (args, host) => {
            const endpoints = { start: '/Sessions/Playing', progress: '/Sessions/Playing/Progress', stop: '/Sessions/Playing/Stopped' };
            if (!Object.prototype.hasOwnProperty.call(endpoints, args.event))
                throw new Error('invalid_report');
            segment(args.itemId);
            const position = tickInteger(args.positionTicks);
            const session = liveTv.session(args.playSessionId);
            const live = session && session.live;
            const restart = args.transition === 'restart';
            // A new attempt supersedes an unfinished play even if the request fails.
            if (args.event === 'start' && !restart) countedStarts.delete(args.itemId);
            // Quality and stream restarts keep the same play: end the old server
            // transcode without posting Stopped or a new Playing (which raises PlayCount).
            if (args.event === 'stop' && restart) {
                if (session)
                    return liveTv.close(host, args.playSessionId, device.id).then(() => ({}));
                if (args.playSessionId && (args.playMethod === 'Transcode' || args.playMethod === 'DirectStream'))
                    return request(host, 'DELETE', '/Videos/ActiveEncodings',
                        { DeviceId: device.id, PlaySessionId: args.playSessionId }).then(() => ({}));
                return Promise.resolve({});
            }
            const release = () => liveTv.close(host, args.playSessionId, device.id).then(() => ({}));
            if (args.event === 'stop' && session && session.reported) return release();
            const sent = request(host, 'POST', args.event === 'start' && restart ? endpoints.progress : endpoints[args.event], {}, Object.assign({
                ItemId: args.itemId, MediaSourceId: args.variantId, PlaySessionId: args.playSessionId,
                PositionTicks: position, IsPaused: Boolean(args.paused),
                IsMuted: Boolean(args.muted), VolumeLevel: args.volume, PlaybackRate: args.rate || 1,
                PlayMethod: args.playMethod, AudioStreamIndex: audioIndex(args.audioStreamIndex),
                SubtitleStreamIndex: subtitleIndex(args.subtitleStreamIndex),
                CanSeek: !live, Failed: Boolean(args.failed)
            }, live && session.liveStreamId ? { LiveStreamId: session.liveStreamId } : {},
            args.event === 'stop' && args.transition === 'advance' ? { NextMediaType: catalogue.nextMediaType(args) } : {},
            args.repeatMode && args.event !== 'stop' ? {
                RepeatMode: args.repeatMode, PlaybackOrder: args.shuffled ? 'Shuffle' : 'Default'
            } : {}, catalogue.queueFields(args)));
            if (args.event === 'start' && !restart)
                return sent.then(() => { countedStarts.add(args.itemId); return {}; });
            if (args.event !== 'stop' || !session)
                return sent.then(() => ({}));
            // The tuner is released even when the stop report itself fails.
            return sent.then(() => {
                session.reported = true;
                return release();
            }, error => release().then(() => { throw error; }, () => { throw error; }));
        },

        favorite: (args, host) => routes.request(host, args.value ? 'POST' : 'DELETE',
            '/UserFavoriteItems/' + segment(args.itemId)).then(() => ({})),
        played: (args, host) => {
            const itemId = segment(args.itemId);
            const mark = parameters => routes.request(host, args.value ? 'POST' : 'DELETE',
                '/UserPlayedItems/' + itemId, parameters).then(() => {
                    countedStarts.delete(args.itemId);
                    return {};
                });
            if (!args.value || countedStarts.has(args.itemId) || !Number.isSafeInteger(args.deviceAt) || args.deviceAt <= 0)
                return mark();
            // Dated marks increment the count. Read back before a retry, and
            // avoid overwriting a later play from another device.
            const clock = {};
            return routes.request(host, 'GET', '/Items/' + itemId, { EnableUserData: true }, undefined, clock).then(raw => {
                const now = clock.now || Date.now();
                const sampled = clock.now && Number.isSafeInteger(clock.receivedAt) && clock.receivedAt > 0;
                const age = (sampled ? clock.receivedAt : Date.now()) - args.deviceAt;
                const at = now - Math.max(0, Math.floor(age / 1000)) * 1000;
                // HTTP Date and DatePlayed both have one-second precision.
                const last = time(raw.UserData && raw.UserData.LastPlayedDate);
                if (last >= at - 1000)
                    return {};
                // After a restart or lost reply, a recent server date may be
                // this play's start. Allow a tenth of the duration for pauses.
                const runtime = Number(raw.RunTimeTicks) / 10000;
                const duration = Number.isFinite(runtime) && runtime > 0 ? runtime
                    : raw.Type === 'Audio' ? 10 * 60000 : 4 * 3600000;
                if (last && at - last <= duration * 1.1)
                    return mark();
                return mark({ DatePlayed: new Date(at).toISOString().slice(0, 19).replace(/[-:T]/g, '') });
            });
        },
        progress: (args, host) => {
            const path = '/UserItems/' + segment(args.itemId) + '/UserData';
            const body = { PlaybackPositionTicks: tickInteger(args.positionTicks) };
            // Servers before 10.9 have no route that sets a resume position.
            return routes.current(host).then(modern => {
                if (!modern)
                    throw new Error('progress_unavailable');
                return routes.request(host, 'POST', path, {}, body);
            }).then(() => ({}));
        },

        // Item menu actions from manifest.json; `pick` shows ui/Picker.qml.
        runItemAction: (args, host) => catalogue.authorizeAction(args, host).then(() => {
            const id = segment(args.itemId);
            switch (args.action) {
            case 'like':
            case 'dislike':
            case 'clearRating':
                return routes.request(host, args.action === 'clearRating' ? 'DELETE' : 'POST', '/UserItems/' + id + '/Rating',
                    { likes: args.action === 'clearRating' ? undefined : args.action === 'like' })
                    .then(() => ({ changed: true, itemId: args.itemId,
                        message: args.action === 'clearRating' ? 'Personal rating cleared'
                            : args.action === 'like' ? 'Liked' : 'Disliked' }));
            case 'playlist':
            case 'collection':
                if (!args.targetId && !args.newName)
                    return { pick: { kind: args.action, itemId: args.itemId } };
                if (args.newName) {
                    return args.action === 'playlist'
                        ? request(host, 'POST', '/Playlists', {}, { Name: args.newName, Ids: [args.itemId], UserId: userId })
                            .then(() => ({ message: 'Added to ' + args.newName }))
                        : request(host, 'POST', '/Collections', { Name: args.newName, Ids: args.itemId })
                            .then(() => ({ message: 'Added to ' + args.newName }));
                }
                return request(host, 'POST', (args.action === 'playlist' ? '/Playlists/' : '/Collections/')
                    + segment(args.targetId) + '/Items', { Ids: args.itemId, UserId: userId })
                    .then(() => ({ message: 'Added to ' + (args.targetName || args.action) }));
            case 'rename':
                if (!args.newName)
                    return { pick: { kind: 'rename', itemId: args.itemId } };
                // The route the menu offered: the playlist endpoint for those
                // who may edit the playlist (10.9+), otherwise the metadata
                // editor's, which takes the whole item from an administrator.
                return catalogue.renameRoute(host, args.itemId).then(({ raw, route }) => {
                    if (route === 'playlist')
                        return request(host, 'POST', '/Playlists/' + id, {}, { Name: args.newName });
                    if (route !== 'editor')
                        throw new Error('permission_denied');
                    raw.Name = args.newName;
                    return request(host, 'POST', '/Items/' + id, {}, raw);
                }).then(() => ({ changed: true, itemId: args.itemId, message: 'Renamed' }));
            case 'delete':
                if (!args.confirmed)
                    return { pick: { kind: 'confirm', itemId: args.itemId } };
                return request(host, 'DELETE', '/Items/' + id).then(() => ({ changed: true, message: 'Deleted' }));
            default:
                throw new Error('unsupported_action');
            }
        }),
        // Where an item could be added, for the picker.
        targets: (args, host) => request(host, 'GET', '/Items', { UserId: userId, Recursive: true,
            IncludeItemTypes: args.kind === 'playlist' ? 'Playlist' : 'BoxSet', SortBy: 'SortName', Limit: 500 })
            .then(result => ({ items: array(result.Items).filter(row => row && id(row.Id)).map(row => ({ id: row.Id, title: row.Name || '' })) })),

        groups: (args, host) => request(host, 'GET', '/SyncPlay/List').then(groups => ({
            items: array(groups).filter(group => group && id(group.GroupId)).map(g => ({ id: g.GroupId, name: g.GroupName || '',
                participants: array(g.Participants) }))
        })),
        groupCreate: (args, host) => groupAction(host, 'New', { GroupName: args.name }),
        groupJoin: (args, host) => groupAction(host, 'Join', { GroupId: args.groupId }),
        groupLeave: (args, host) => groupAction(host, 'Leave'),
        groupSend: (args, host) => {
            const entry = args.entryId || '00000000-0000-0000-0000-000000000000';
            switch (args.action) {
            case 'pause': return groupAction(host, 'Pause');
            case 'unpause': return groupAction(host, 'Unpause');
            case 'seek': return groupAction(host, 'Seek', { PositionTicks: tickInteger(args.positionTicks) });
            case 'next': return groupAction(host, 'NextItem', { PlaylistItemId: entry });
            case 'previous': return groupAction(host, 'PreviousItem', { PlaylistItemId: entry });
            case 'play': return groupAction(host, 'SetPlaylistItem', { PlaylistItemId: entry });
            case 'setQueue': return groupAction(host, 'SetNewQueue', { PlayingQueue: args.itemIds,
                PlayingItemPosition: args.index, StartPositionTicks: tickInteger(args.positionTicks) });
            case 'queue': return groupAction(host, 'Queue', { ItemIds: args.itemIds, Mode: args.next ? 'QueueNext' : 'Queue' });
            case 'move': return groupAction(host, 'MovePlaylistItem', { PlaylistItemId: entry, NewIndex: Math.max(0, args.index) });
            case 'remove': return groupAction(host, 'RemoveFromPlaylist', { PlaylistItemIds: args.entryIds,
                ClearPlaylist: false, ClearPlayingItem: false });
            case 'buffering': return groupAction(host, args.buffering ? 'Buffering' : 'Ready', {
                When: new Date(args.at).toISOString(), PositionTicks: tickInteger(args.positionTicks),
                IsPlaying: Boolean(args.playing), PlaylistItemId: entry });
            case 'ping': return groupAction(host, 'Ping', { Ping: Math.round(args.ms) });
            // The group's queue policy; every member sees it in the next queue event.
            case 'repeat':
                if (repeatModes.indexOf(args.mode) < 0)
                    throw new Error('invalid_group_action');
                return groupAction(host, 'SetRepeatMode', { Mode: args.mode });
            case 'shuffle': return groupAction(host, 'SetShuffleMode', { Mode: args.value ? 'Shuffle' : 'Sorted' });
            // This member only: the group stops waiting for it to buffer.
            case 'ignoreWait': return groupAction(host, 'SetIgnoreWait', { IgnoreWait: args.value === true });
            default: throw new Error('invalid_group_action');
            }
        },
        clock: (args, host) => request(host, 'GET', '/GetUtcTime').then(result => ({
            received: time(result.RequestReceptionTime), sent: time(result.ResponseTransmissionTime)
        })),

        signOut: (args, host) => {
            countedStarts.clear();
            ++liveCheck;
            if (disconnect)
                disconnect();
            return request(host, 'POST', '/Sessions/Logout').then(() => ({}), () => ({}));
        }
    };
}
