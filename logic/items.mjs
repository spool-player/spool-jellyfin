// SPDX-License-Identifier: MPL-2.0
// Jellyfin JSON to Spool's normalized shapes (see sdk/provider.d.ts).

export const fields = 'SortName,Overview,ProductionYear,PremiereDate,EndDate,Status,DateCreated,DateLastContentAdded,'
    + 'ImageTags,BackdropImageTags,ParentBackdropImageTags,ParentThumbImageTag,SeriesPrimaryImageTag,UserData,'
    + 'RunTimeTicks,ChildCount,RecursiveItemCount,LocationType,IsVirtualItem,Genres,Tags,Studios,ProviderIds,'
    + 'OfficialRating,CommunityRating,CriticRating,AlbumPrimaryImageTag';

// The normalized Item has no preview descriptor; resolve fetches the selected
// edition's Trickplay map when it is actually needed for playback.
export const detailFields = fields + ',People,MediaSources,ExternalUrls';

export const collectionTypes = Object.freeze(Object.assign(Object.create(null), {
    movies: 'Movie', tvshows: 'Series', playlists: 'Playlist', boxsets: 'BoxSet',
    music: 'MusicAlbum', books: 'Book,AudioBook', photos: 'PhotoAlbum,Photo', musicvideos: 'MusicVideo',
    homevideos: 'Folder,Video,PhotoAlbum,Photo'
}));

// Ticks can exceed JS's safe integers; pass them on as decimal strings.
export function ticks(value) {
    if (Number.isSafeInteger(value) && value >= 0)
        return String(value);
    if (typeof value !== 'string' || !/^\d+$/.test(value))
        return undefined;
    const decimal = value.replace(/^0+(?=\d)/, '');
    return decimal.length < 19 || (decimal.length === 19 && decimal <= '9223372036854775807') ? decimal : undefined;
}

// Jellyfin writes seven fractional digits, which Date.parse does not take.
export function time(value) {
    if (!value)
        return 0;
    const parsed = Date.parse(String(value).replace(/(\.\d{3})\d+/, '$1'));
    return Number.isFinite(parsed) ? parsed : 0;
}

export function id(value) {
    if (typeof value !== 'string' || !value.trim() || value === '.' || value === '..' || /[\u0000-\u001f\u007f]/.test(value))
        return undefined;
    try {
        encodeURIComponent(value);
        return value;
    } catch (error) {
        return undefined;
    }
}

export const array = value => Array.isArray(value) ? value : [];
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' ? value : '';
const number = value => Number.isFinite(value) && value >= 0 ? value : 0;
export const mediaSources = value => array(value).filter(source => source && id(source.Id));
export const mediaStreams = value => array(value).filter(stream => stream && ['Video', 'Audio', 'Subtitle'].includes(stream.Type));
export const hasStreamIndex = raw => Number.isSafeInteger(raw.Index) && raw.Index >= 0 && raw.Index <= 2147483647;

export function stream(raw) {
    return {
        index: raw.Index, type: raw.Type, codec: text(raw.Codec), profile: text(raw.Profile),
        language: text(raw.Language), title: text(raw.DisplayTitle) || text(raw.Title),
        width: number(raw.Width), height: number(raw.Height),
        frameRate: number(raw.RealFrameRate) || number(raw.AverageFrameRate),
        bitrate: number(raw.BitRate), bitDepth: number(raw.BitDepth), channels: number(raw.Channels),
        sampleRate: number(raw.SampleRate), range: text(raw.VideoRange), rangeType: text(raw.VideoRangeType),
        default: raw.IsDefault === true, forced: raw.IsForced === true,
        external: raw.IsExternal === true || raw.Type === 'Subtitle' && raw.DeliveryMethod === 'External',
        interlaced: raw.IsInterlaced === true
    };
}

// Only the file name leaves the server: full paths reveal its layout.
function variant(raw) {
    return {
        id: raw.Id, label: text(raw.Name), container: text(raw.Container).split(',')[0],
        filename: (!raw.IsRemote && (!raw.Protocol || raw.Protocol === 'File') ? text(raw.Path) : '').split(/[\\/]/).pop(),
        sizeBytes: ticks(raw.Size), bitrate: number(raw.Bitrate), runtimeTicks: ticks(raw.RunTimeTicks),
        streams: mediaStreams(raw.MediaStreams).filter(hasStreamIndex).map(stream)
    };
}

const programmeFlags = [['IsLive', 'live'], ['IsPremiere', 'premiere'], ['IsRepeat', 'repeat'], ['IsNew', 'new'],
    ['IsHD', 'hd'], ['IsMovie', 'movie'], ['IsSeries', 'series'], ['IsNews', 'news'], ['IsKids', 'kids'],
    ['IsSports', 'sports']];

// One guide cell; undefined when the row has no usable identity or airing window.
export function programme(raw) {
    if (!raw || !id(raw.Id) || !id(raw.ChannelId))
        return undefined;
    const start = time(raw.StartDate);
    const end = time(raw.EndDate);
    if (!start || !end || end <= start)
        return undefined;
    const cell = { id: raw.Id, channelId: raw.ChannelId, title: text(raw.Name), startMs: start, endMs: end };
    if (text(raw.EpisodeTitle))
        cell.episodeTitle = raw.EpisodeTitle;
    if (Number.isInteger(raw.ParentIndexNumber))
        cell.season = raw.ParentIndexNumber;
    if (Number.isInteger(raw.IndexNumber))
        cell.episode = raw.IndexNumber;
    const tag = text((raw.ImageTags || {}).Primary);
    if (tag)
        cell.thumbTag = tag;
    const flags = programmeFlags.filter(([key]) => raw[key] === true).map(([, flag]) => flag);
    if (flags.length)
        cell.flags = flags;
    return cell;
}

const containerTypes = new Set(['Series', 'Season', 'BoxSet', 'Playlist']);

export function item(raw, features = {}) {
    if (!raw || !id(raw.Id))
        throw new Error('missing_id');
    const user = raw.UserData || {};
    const images = raw.ImageTags || {};
    const backdrops = array(raw.BackdropImageTags);
    const type = text(raw.Type) || 'Folder';
    const container = containerTypes.has(type);
    const countable = number(raw.RecursiveItemCount) > 0;
    const result = {
        id: raw.Id, title: text(raw.Name), sortName: text(raw.SortName), type: type,
        entryId: typeof raw.PlaylistItemId === 'string' ? id(raw.PlaylistItemId)
            : Number.isSafeInteger(raw.PlaylistItemId) ? String(raw.PlaylistItemId) : undefined,
        overview: text(raw.Overview), year: number(raw.ProductionYear),
        runtimeTicks: ticks(raw.RunTimeTicks), resumeTicks: ticks(user.PlaybackPositionTicks),
        favorite: user.IsFavorite === true,
        // Empty containers (zero countable episodes) must not show a watched mark or a 0 count.
        played: container ? countable && user.Played === true : user.Played === true,
        unplayedCount: container && countable && Number.isSafeInteger(user.UnplayedItemCount)
            && user.UnplayedItemCount >= 0 ? user.UnplayedItemCount : undefined,
        playCount: number(user.PlayCount),
        datePlayed: text(user.LastPlayedDate), dateCreated: text(raw.DateCreated),
        dateUpdated: text(raw.DateLastContentAdded), premiereDate: text(raw.PremiereDate), endDate: text(raw.EndDate),
        status: text(raw.Status), childCount: number(raw.ChildCount) || number(raw.RecursiveItemCount),
        virtual: raw.IsVirtualItem === true || raw.LocationType === 'Virtual',
        seriesId: id(raw.SeriesId), seriesName: text(raw.SeriesName), seasonId: id(raw.SeasonId),
        // Season 0 holds specials; keep it rather than reading it as missing.
        season: Number.isInteger(raw.ParentIndexNumber) ? raw.ParentIndexNumber : undefined,
        episode: Number.isInteger(raw.IndexNumber) ? raw.IndexNumber : undefined,
        episodeEnd: Number.isInteger(raw.IndexNumberEnd) && Number.isInteger(raw.IndexNumber)
            && raw.IndexNumberEnd > raw.IndexNumber ? raw.IndexNumberEnd : undefined,
        album: text(raw.Album), albumId: id(raw.AlbumId), albumArtist: text(raw.AlbumArtist),
        posterTag: text(images.Primary), logoTag: text(images.Logo), bannerTag: text(images.Banner),
        thumbTag: text(images.Thumb) || (features.artworkOwners && id(raw.ParentThumbItemId) ? text(raw.ParentThumbImageTag) : ''),
        thumbItemId: text(images.Thumb) || !features.artworkOwners ? undefined : id(raw.ParentThumbItemId),
        backdropTag: text(backdrops[0])
            || (features.artworkOwners && id(raw.ParentBackdropItemId) ? text(array(raw.ParentBackdropImageTags)[0]) : ''),
        backdropItemId: text(backdrops[0]) || !features.artworkOwners ? undefined : id(raw.ParentBackdropItemId),
        seriesPosterTag: text(raw.SeriesPrimaryImageTag), albumPosterTag: text(raw.AlbumPrimaryImageTag),
        genres: array(raw.Genres).filter(genre => typeof genre === 'string'),
        tags: array(raw.Tags).filter(tag => typeof tag === 'string'),
        studios: array(raw.Studios).map(studio => studio && text(studio.Name)).filter(Boolean),
        officialRating: text(raw.OfficialRating), communityRating: number(raw.CommunityRating),
        criticRating: number(raw.CriticRating), externalIds: object(raw.ProviderIds) ? raw.ProviderIds : {}
    };
    if (result.type === 'TvChannel') {
        const number = text(raw.ChannelNumber) || text(raw.Number);
        if (number)
            result.channelNumber = number;
        if (raw.ChannelType === 'Radio')
            result.radio = true;
        const airing = programme(Object.assign({ ChannelId: raw.Id }, raw.CurrentProgram || {}));
        if (airing && raw.CurrentProgram)
            result.airing = airing;
    } else if (raw.Type === 'Program') {
        // Jellyfin calls a guide entry a Program; Spool's name says what it is.
        result.type = 'TvProgram';
        const cell = programme(raw);
        if (cell) {
            result.channelId = cell.channelId;
            result.startMs = cell.startMs;
            result.endMs = cell.endMs;
        }
        if (text(raw.ChannelName))
            result.channelName = raw.ChannelName;
    }
    if (Array.isArray(raw.People))
        result.people = raw.People.filter(p => p && id(p.Id)).map(p => ({
            id: p.Id, name: text(p.Name), type: text(p.Type), role: text(p.Role), imageTag: text(p.PrimaryImageTag)
        }));
    if (Array.isArray(raw.MediaSources))
        result.variants = mediaSources(raw.MediaSources).map(variant);
    if (Array.isArray(raw.ExternalUrls))
        result.links = raw.ExternalUrls.filter(link => link && typeof link.Url === 'string'
            && /^https?:\/\/[^/?#@\s\\]+(?:[/?#]|$)/i.test(link.Url) && !/[\s\\]/.test(link.Url))
            .map(link => ({ name: text(link.Name), url: link.Url }));
    return result;
}

export function page(result, start, limit, features = {}, positional = false) {
    const rows = Array.isArray(result) ? result : array(result && result.Items);
    const end = start + rows.length;
    const count = result && result.TotalRecordCount;
    const total = Number.isSafeInteger(count) && count >= (rows.length ? end : 0) ? count : null;
    const exhausted = rows.length === 0 || !Number.isSafeInteger(end) || (total !== null ? end >= total : rows.length < limit);
    const items = rows.filter(row => row && id(row.Id)).map(row => item(row, features));
    const page = { items: items, total: total, exhausted: exhausted, cursor: exhausted ? null : String(end) };
    if (positional)
        page.seekable = total !== null && items.length === rows.length && rows.length === Math.min(limit, Math.max(0, total - start));
    return page;
}

// The widths the server made previews at, nearest to what the player draws.
export function trickplay(raw, variantId, server, headers) {
    const maps = raw && raw.Trickplay;
    const all = object(maps) && id(variantId) && Object.prototype.hasOwnProperty.call(maps, variantId) ? maps[variantId] : null;
    if (!object(all) || !id(raw.Id))
        return undefined;
    const widths = Object.values(all).filter(info => info && ['Width', 'Height', 'TileWidth', 'TileHeight',
        'ThumbnailCount', 'Interval'].every(key => Number.isInteger(info[key]) && info[key] > 0 && info[key] <= 2147483647)
        // Match the native preview loader's texture bounds before choosing a width.
        && info.Width * info.Height <= 1024 * 1024
        && info.Width * info.TileWidth <= 16384 && info.Height * info.TileHeight <= 16384);
    const best = widths.reduce((chosen, tile) => !chosen || Math.abs(tile.Width - 320) < Math.abs(chosen.Width - 320)
        || (Math.abs(tile.Width - 320) === Math.abs(chosen.Width - 320) && tile.Width < chosen.Width)
        ? tile : chosen, null);
    return best ? { width: best.Width, height: best.Height, columns: best.TileWidth, rows: best.TileHeight,
        count: best.ThumbnailCount, intervalMs: best.Interval,
        urlTemplate: server + '/Videos/' + encodeURIComponent(raw.Id) + '/Trickplay/' + best.Width
            + '/{index}.jpg?MediaSourceId=' + encodeURIComponent(variantId), headers: headers } : undefined;
}

const segmentTypes = ['Intro', 'Outro', 'Recap', 'Preview', 'Commercial'];
export function segments(result) {
    const markers = [];
    for (const row of array(result && result.Items)) {
        if (!row || !segmentTypes.includes(row.Type))
            continue;
        const start = ticks(row.StartTicks);
        const end = ticks(row.EndTicks);
        if (start !== undefined && end !== undefined && (start.length < end.length || start.length === end.length && start < end))
            markers.push({ type: row.Type, startTicks: start, endTicks: end });
    }
    return markers;
}
