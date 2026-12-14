// SPDX-License-Identifier: MPL-2.0
// Current Jellyfin routes only: the hidden /Users/{id}/... aliases answer 404
// here, as they will once the server drops them. Also renaming, which must
// work for playlist owners who are not administrators.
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

// A server keyed by "METHOD path"; anything else, every /Users/{id}/ alias included, is a 404.
function server(userId, policy, routes) {
    const calls = [];
    const host = {
        isLogEnabled: quiet.isLogEnabled, log: quiet.log, device: { id: 'device' },
        capabilities: { 'itemActions': true }, emit: () => {},
        http: (url, options) => {
            const method = options.method || 'GET';
            const path = url.replace(/^https:\/\/media\.example\/jf/, '').split('?')[0];
            const call = { method: method, path: path, body: options.body ? JSON.parse(options.body) : undefined };
            calls.push(call);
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

function userState() {
    const film = { Id: 'film', Name: 'Film', Type: 'Movie' };
    const f = server('u', {}, {
        'GET /UserItems/Resume': { Items: [film], TotalRecordCount: 1 },
        'POST /UserFavoriteItems/film': {}, 'DELETE /UserFavoriteItems/film': {},
        'POST /UserPlayedItems/film': {}, 'DELETE /UserPlayedItems/film': {}
    });
    return f.source.resume({ limit: 5 }, f.host).then(result => {
        check(result.items.length === 1, 'resume comes from /UserItems/Resume');
        return Promise.all([f.source.favorite({ itemId: 'film', value: true }, f.host),
            f.source.favorite({ itemId: 'film', value: false }, f.host),
            f.source.played({ itemId: 'film', value: true }, f.host),
            f.source.played({ itemId: 'film', value: false }, f.host)]);
    }).then(() => check(mutations(f.calls).map(call => call.method + ' ' + call.path).join(',')
        === 'POST /UserFavoriteItems/film,DELETE /UserFavoriteItems/film,POST /UserPlayedItems/film,DELETE /UserPlayedItems/film',
        'favourite and played state use the current routes'));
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

export function routeContracts() {
    return userState().then(renames);
}
