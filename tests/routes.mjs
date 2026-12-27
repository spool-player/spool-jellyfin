// SPDX-License-Identifier: MPL-2.0
// The user's routes in the form the server's version takes: a 10.9+ server
// here answers 404 to the hidden /Users/{id}/... aliases, as it will once it
// drops them, and a 10.8 one has only those (10.8.13's OpenAPI). Also
// renaming and playlist editing, offered exactly where the server allows them.
import { createSource } from '../logic/provider.mjs';
import { logging } from './host.mjs';
const quiet = logging();

function check(value, message) {
    if (!value)
        throw new Error('route contract: ' + message);
}
function fails(operation, code) {
    return Promise.resolve().then(operation).then(() => {
        throw new Error('route contract: expected ' + code);
    }, error => check(error.message === code, 'expected ' + code + ', got ' + error.message));
}
const respond = (value, status = 200) => Promise.resolve({ status: status, body: value === undefined ? '' : JSON.stringify(value) });

const current = '12.4.0';
const old = '10.8.13';

// A server of `version` keyed by "METHOD path"; anything else is a 404.
function server(userId, policy, routes, version = current) {
    const calls = [];
    const host = {
        isLogEnabled: quiet.isLogEnabled, log: quiet.log, device: { id: 'device' },
        capabilities: { 'itemActions': true, 'collectionEditing': true }, emit: () => {},
        http: (url, options) => {
            const method = options.method || 'GET';
            const path = url.replace(/^https:\/\/media\.example\/jf/, '').split('?')[0];
            const call = { method: method, path: path, body: options.body ? JSON.parse(options.body) : undefined };
            calls.push(call);
            if (method === 'GET' && path === '/System/Info/Public')
                return respond({ Id: 'server', Version: version });
            if (method === 'GET' && path === '/Users/' + userId)
                return respond({ Id: userId, Policy: policy });
            const route = routes[method + ' ' + path];
            if (route === undefined)
                return respond({}, 404);
            return typeof route === 'function' ? route(call) : respond(route);
        }
    };
    const source = createSource({ server: 'https://media.example/jf', token: 'token', userId: userId }, host);
    return { calls: calls, host: host, source: source };
}

const mutations = calls => calls.filter(call => call.method !== 'GET');

// The same calls on each server, at the routes that server has. A server
// before 10.9 has no route that sets a resume position (`at.progress` empty).
function userState(version, at) {
    const film = { Id: 'film', Name: 'Film', Type: 'Movie' };
    const routes = {
        ['GET ' + at.views]: { Items: [{ Id: 'films', Name: 'Films', CollectionType: 'movies' }] },
        ['GET ' + at.resume]: { Items: [film], TotalRecordCount: 1 },
        ['GET ' + at.item]: film,
        ['GET ' + at.latest]: [film],
        ['GET ' + at.trailers]: [film], ['GET ' + at.extras]: [film],
        ['POST ' + at.favorite]: {}, ['DELETE ' + at.favorite]: {},
        ['POST ' + at.played]: {}, ['DELETE ' + at.played]: {}
    };
    if (at.progress)
        routes['POST ' + at.progress] = {};
    const f = server('u', {}, routes, version);
    const v = ' on ' + version;
    return f.source.libraries({}, f.host).then(result => {
        check(result.items.length === 1, 'libraries come from ' + at.views + v);
        return f.source.resume({ limit: 5 }, f.host);
    }).then(result => {
        check(result.items.length === 1, 'resume comes from ' + at.resume + v);
        return f.source.details({ itemId: 'film' }, f.host);
    }).then(result => {
        check(result.item.id === 'film', 'details come from ' + at.item + v);
        return f.source.latest({ parentId: 'films', limit: 5 }, f.host);
    }).then(result => {
        check(result.items.length === 1, 'latest comes from ' + at.latest + v);
        return f.source.relatedMedia({ itemId: 'film', kind: 'trailers' }, f.host);
    }).then(result => {
        check(result.items.length === 1, 'trailers come from ' + at.trailers + v);
        return f.source.relatedMedia({ itemId: 'film', kind: 'extras' }, f.host);
    }).then(result => {
        check(result.items.length === 1, 'special features come from ' + at.extras + v);
        return f.source.favorite({ itemId: 'film', value: true }, f.host);
    }).then(() => f.source.favorite({ itemId: 'film', value: false }, f.host))
        .then(() => f.source.played({ itemId: 'film', value: true }, f.host))
        .then(() => f.source.played({ itemId: 'film', value: false }, f.host))
        .then(() => at.progress ? f.source.progress({ itemId: 'film', positionTicks: '0' }, f.host)
            : fails(() => f.source.progress({ itemId: 'film', positionTicks: '0' }, f.host), 'progress_unavailable'))
        .then(() => {
            check(mutations(f.calls).map(call => call.method + ' ' + call.path).join(',')
                === ['POST ' + at.favorite, 'DELETE ' + at.favorite, 'POST ' + at.played, 'DELETE ' + at.played]
                    .concat(at.progress ? ['POST ' + at.progress] : []).join(','),
                'favourite, played and progress use ' + version + ' routes, and nothing is sent where a server has none');
            check(f.calls.filter(call => call.path === '/System/Info/Public').length === 1,
                'the server version is read once a session, not per request');
        });
}

// Quick Connect starts with the method the server's version takes.
function quickConnect(version, method) {
    const f = server('u', {}, {
        [method + ' /QuickConnect/Initiate']: { Code: '123456', Secret: 'secret' }
    }, version);
    return f.source.quickConnectStart({ server: 'https://media.example/jf' }, f.host).then(result =>
        check(result.code === '123456' && f.calls.some(call => call.method === method && call.path === '/QuickConnect/Initiate'),
            'Quick Connect starts with a ' + method + ' on ' + version));
}

// Sign-in shows each public user's picture at the route their server has.
function loginPictures(version, expected) {
    const host = {
        isLogEnabled: quiet.isLogEnabled, log: quiet.log, device: { id: 'device' },
        http: url => {
            const path = url.replace(/^https:\/\/media\.example\/jf/, '').split('?')[0];
            if (path === '/System/Info/Public')
                return respond({ Id: 'server', Version: version });
            if (path === '/Users/Public')
                return respond([{ Id: 'viewer', Name: 'Viewer', PrimaryImageTag: 'tag' }]);
            return respond(false);
        }
    };
    return createSource({}, host).probe({ server: 'https://media.example/jf' }, host).then(result =>
        check(result.users[0].image === 'https://media.example/jf' + expected, 'login pictures use ' + expected));
}

function renames() {
    // A viewer who owns a playlist and may manage collections, but is not an administrator.
    const playlist = { Id: 'list', Name: 'Old', Type: 'Playlist', CanEditItems: true, OwnerUserId: 'viewer' };
    const box = { Id: 'box', Name: 'Box', Type: 'BoxSet', Overview: 'Kept', Genres: ['Drama'] };
    const viewer = server('viewer', { IsAdministrator: false, EnableCollectionManagement: true }, {
        'GET /Items/list': playlist, 'GET /Items/box': box,
        'GET /Playlists/list/Users/viewer': { CanEdit: true },
        'POST /Playlists/list': () => respond(undefined, 204),
        // The metadata editor's endpoint is for administrators only.
        'POST /Items/list': () => respond({}, 403)
    });
    const admin = server('admin', { IsAdministrator: true }, {
        'GET /Items/box': box, 'POST /Items/box': () => respond(undefined, 204)
    });
    return viewer.source.itemActions({ itemId: 'list' }, viewer.host).then(menu => {
        check(menu.actions.some(a => a.id === 'rename'), 'a playlist owner may rename it');
        return viewer.source.runItemAction({ action: 'rename', itemId: 'list', itemType: 'Playlist', newName: 'New' },
            viewer.host);
    }).then(result => {
        const sent = mutations(viewer.calls);
        check(result.changed && sent.length === 1 && sent[0].method === 'POST' && sent[0].path === '/Playlists/list'
            && JSON.stringify(sent[0].body) === '{"Name":"New"}',
            'a playlist is renamed through /Playlists/{id} with only its name, which owners may do');
        return viewer.source.itemActions({ itemId: 'box' }, viewer.host);
    }).then(menu => {
        check(!menu.actions.some(a => a.id === 'rename'),
            'collection managers who are not administrators are not offered collection rename');
        return fails(() => viewer.source.runItemAction({ action: 'rename', itemId: 'box', itemType: 'BoxSet',
            newName: 'New' }, viewer.host), 'permission_denied');
    }).then(() => {
        check(mutations(viewer.calls).length === 1, 'a refused collection rename sends nothing');
        return admin.source.itemActions({ itemId: 'box' }, admin.host);
    }).then(menu => {
        check(menu.actions.some(a => a.id === 'rename'), 'administrators may rename collections');
        return admin.source.runItemAction({ action: 'rename', itemId: 'box', itemType: 'BoxSet', newName: 'Saga' },
            admin.host);
    }).then(result => {
        const sent = mutations(admin.calls);
        check(result.changed && sent.length === 1 && sent[0].path === '/Items/box' && sent[0].body.Name === 'Saga'
            && sent[0].body.Overview === 'Kept' && sent[0].body.Genres[0] === 'Drama',
            'a collection is renamed by sending back the whole item with its new name');
    });
}

// Before 10.9 there is no playlist endpoint to rename through, only the
// metadata editor's, which is for administrators.
function oldRenames() {
    const playlist = { Id: 'list', Name: 'Old', Type: 'Playlist', CanEditItems: true, OwnerUserId: 'viewer' };
    const viewer = server('viewer', { IsAdministrator: false }, {
        'GET /Users/viewer/Items/list': playlist, 'POST /Items/list': () => respond({}, 403)
    }, old);
    const admin = server('admin', { IsAdministrator: true }, {
        'GET /Users/admin/Items/list': playlist, 'POST /Items/list': () => respond(undefined, 204)
    }, old);
    return viewer.source.itemActions({ itemId: 'list' }, viewer.host).then(menu => {
        check(!menu.actions.some(a => a.id === 'rename'),
            'before 10.9 a playlist owner who is not an administrator is not offered rename');
        return fails(() => viewer.source.runItemAction({ action: 'rename', itemId: 'list', itemType: 'Playlist',
            newName: 'New' }, viewer.host), 'permission_denied');
    }).then(() => {
        check(mutations(viewer.calls).length === 0, 'a refused playlist rename sends nothing');
        return admin.source.itemActions({ itemId: 'list' }, admin.host);
    }).then(menu => {
        check(menu.actions.some(a => a.id === 'rename'), 'before 10.9 administrators may rename playlists');
        return admin.source.runItemAction({ action: 'rename', itemId: 'list', itemType: 'Playlist', newName: 'New' },
            admin.host);
    }).then(result => {
        const sent = mutations(admin.calls);
        check(result.changed && sent.length === 1 && sent[0].path === '/Items/list' && sent[0].body.Name === 'New'
            && sent[0].body.OwnerUserId === 'viewer', 'before 10.9 a playlist is renamed through the metadata editor');
    });
}

// 10.9+ lets only a playlist's owner and the users it is shared with to edit
// change it through /Playlists/{id}; administrators are not exempt. The share
// lookup answers 404 for a playlist the user can see but is not on the list
// of: another user's public playlist, or a library .m3u. Jellyfin's item DTO
// carries no OwnerUserId, so the lookup is all there is to go on.
function sharedRenames() {
    const playlist = { Id: 'list', Name: 'Theirs', Type: 'Playlist', Overview: 'Kept' };
    const unshared = () => respond('User permissions not found', 404);
    const refused = () => respond({}, 403);
    const admin = server('admin', { IsAdministrator: true }, {
        'GET /Items/list': playlist, 'GET /Playlists/list/Users/admin': unshared,
        'POST /Playlists/list': refused, 'DELETE /Playlists/list/Items': refused,
        'POST /Items/list': () => respond(undefined, 204)
    });
    const editor = server('editor', { IsAdministrator: false }, {
        'GET /Items/list': playlist, 'GET /Playlists/list/Users/editor': { UserId: 'editor', CanEdit: true },
        'POST /Playlists/list': () => respond(undefined, 204), 'POST /Items/list': refused
    });
    const stranger = server('stranger', { IsAdministrator: false }, {
        'GET /Items/list': playlist, 'GET /Playlists/list/Users/stranger': unshared,
        'POST /Playlists/list': refused, 'POST /Items/list': refused
    });
    const sharedAdmin = server('admin', { IsAdministrator: true }, {
        'GET /Items/list': playlist, 'GET /Playlists/list/Users/admin': { UserId: 'admin', CanEdit: true },
        'POST /Playlists/list': () => respond(undefined, 204), 'POST /Items/list': () => respond(undefined, 204)
    });
    const rename = (f, newName) => f.source.runItemAction({ action: 'rename', itemId: 'list', itemType: 'Playlist',
        newName: newName }, f.host);
    return admin.source.itemActions({ itemId: 'list' }, admin.host).then(menu => {
        check(menu.actions.some(a => a.id === 'rename'), 'an administrator may rename a playlist not shared with them');
        return rename(admin, 'Ours');
    }).then(result => {
        const sent = mutations(admin.calls);
        check(result.changed && sent.length === 1 && sent[0].path === '/Items/list' && sent[0].body.Name === 'Ours'
            && sent[0].body.Overview === 'Kept',
            'an administrator renames a playlist not shared with them through the metadata editor, not /Playlists/{id}');
        return admin.source.collectionInfo({ containerId: 'list' }, admin.host);
    }).then(info => {
        check(!info.removable && info.moveMode === 'none',
            'an administrator is not offered removing or moving entries of a playlist not shared with them');
        return fails(() => admin.source.collectionRemove({ containerId: 'list', entryId: 'entry' }, admin.host),
            'permission_denied');
    }).then(() => {
        check(mutations(admin.calls).length === 1, 'a refused entry removal sends nothing');
        return editor.source.itemActions({ itemId: 'list' }, editor.host);
    }).then(menu => {
        check(menu.actions.some(a => a.id === 'rename'), 'a user the playlist is shared with to edit may rename it');
        return rename(editor, 'Shared');
    }).then(result => {
        const sent = mutations(editor.calls);
        check(result.changed && sent.length === 1 && sent[0].path === '/Playlists/list'
            && JSON.stringify(sent[0].body) === '{"Name":"Shared"}', 'a CanEdit user renames through /Playlists/{id}');
        return stranger.source.itemActions({ itemId: 'list' }, stranger.host);
    }).then(menu => {
        check(!menu.actions.some(a => a.id === 'rename'),
            'a user who neither may edit a playlist nor administers the server is not offered rename');
        return fails(() => rename(stranger, 'Mine'), 'permission_denied');
    }).then(() => {
        check(mutations(stranger.calls).length === 0, 'a refused playlist rename sends nothing');
        return rename(sharedAdmin, 'Both');
    }).then(() => {
        const sent = mutations(sharedAdmin.calls);
        check(sent.length === 1 && sent[0].path === '/Playlists/list',
            'an administrator who may edit a playlist renames it through /Playlists/{id}');
    });
}

// Before 10.9 there is no share list to ask, and the server checks nothing:
// the owner, an administrator, or an item that says it may be edited may.
function oldEditing() {
    const playlist = { Id: 'list', Name: 'Old', Type: 'Playlist' };
    const admin = server('admin', { IsAdministrator: true }, { 'GET /Users/admin/Items/list': playlist }, old);
    const viewer = server('viewer', { IsAdministrator: false }, { 'GET /Users/viewer/Items/list': playlist }, old);
    const editable = server('viewer', { IsAdministrator: false },
        { 'GET /Users/viewer/Items/list': Object.assign({ CanEditItems: true }, playlist) }, old);
    const lookups = f => f.calls.filter(call => /^\/Playlists\/list\/Users\//.test(call.path)).length;
    return Promise.all([admin, viewer, editable].map(f => f.source.collectionInfo({ containerId: 'list' }, f.host)))
        .then(([forAdmin, forViewer, forEditable]) => {
            check(forAdmin.removable && !forViewer.removable && forEditable.removable,
                'before 10.9 an administrator, or an item with edit rights, may edit a playlist and others may not');
            check([admin, viewer, editable].every(f => lookups(f) === 0), 'before 10.9 no share lookup is sent');
        });
}

function cancelledFirstRead() {
    const f = server('u', {}, { 'GET /Users/u/Views': { Items: [] } }, old);
    const abandoned = Object.assign({}, f.host, { http: () => new Promise(() => {}) });
    f.source.search({ query: 'a', limit: 2 }, abandoned);
    const libraries = f.source.libraries({}, f.host);
    check(f.calls.some(call => call.path === '/System/Info/Public'), 'a cancelled search cannot own the version probe');
    return libraries.then(() => check(f.calls.some(call => call.path === '/Users/u/Views'), 'later reads use the legacy route'));
}

export function routeContracts() {
    return userState(current, { views: '/UserViews', resume: '/UserItems/Resume', item: '/Items/film',
        latest: '/Items/Latest', trailers: '/Items/film/LocalTrailers', extras: '/Items/film/SpecialFeatures',
        favorite: '/UserFavoriteItems/film', played: '/UserPlayedItems/film', progress: '/UserItems/film/UserData' })
        .then(() => userState(old, { views: '/Users/u/Views', resume: '/Users/u/Items/Resume', item: '/Users/u/Items/film',
            latest: '/Users/u/Items/Latest', trailers: '/Users/u/Items/film/LocalTrailers',
            extras: '/Users/u/Items/film/SpecialFeatures',
            favorite: '/Users/u/FavoriteItems/film', played: '/Users/u/PlayedItems/film', progress: '' }))
        .then(() => quickConnect(current, 'POST'))
        .then(() => quickConnect(old, 'GET'))
        .then(() => loginPictures(current, '/UserImage?userId=viewer&tag=tag'))
        .then(() => loginPictures(old, '/Users/viewer/Images/Primary?tag=tag&maxWidth=160'))
        .then(renames).then(sharedRenames).then(oldRenames).then(oldEditing).then(cancelledFirstRead);
}
