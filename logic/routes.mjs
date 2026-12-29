// SPDX-License-Identifier: MPL-2.0

// Jellyfin 10.9 gave the signed-in user's own routes a form that names the
// user with `userId` (/UserViews, /Items/{id}, /UserItems/...) and hid the
// /Users/{id}/... form it had used since 10.0. Servers before 10.9 have only
// the old form, so those get it; everything else is the same on both.

// Whether a server of this version takes the 10.9 routes. A version this
// cannot read is a newer format, not an older one.
export function currentRoutes(version) {
    const match = /^(\d+)\.(\d+)\./.exec(String(version || ''));
    return !match || Number(match[1]) > 10 || (Number(match[1]) === 10 && Number(match[2]) >= 9);
}

// The pre-10.9 path for a 10.9 user route, given /Users/{id}.
function legacyPath(user, path) {
    if (path === '/UserViews')
        return user + '/Views';
    if (path === '/Users/Configuration')
        return user + '/Configuration';
    const owned = /^\/User(Items|PlayedItems|FavoriteItems)(\/.+)$/.exec(path);
    if (owned)
        return user + '/' + owned[1] + owned[2];
    // An item, /Items/Latest, and an item's trailers and special features.
    return /^\/Items\/[^/]+(\/LocalTrailers|\/SpecialFeatures)?$/.test(path) ? user + path : path;
}

// What one read of /System/Info/Public says. A server that answers at all
// but not with its version is treated as current; a request that never
// arrived is not an answer.
export function readCurrent(info) {
    return info.then(value => currentRoutes(value.Version), error => {
        if (/^http_\d+$/.test(error.message))
            return true;
        throw error;
    });
}

export function createRoutes({ request, segment, userId, sourceHost }) {
    // Decided once a session; a request that never arrived is retried.
    let decided = null;
    function current(host) {
        if (!decided) {
            decided = readCurrent(request(sourceHost.http ? sourceHost : host, 'GET', '/System/Info/Public')).catch(error => {
                decided = null;
                throw error;
            });
        }
        return decided;
    }
    // A request for one of the user's routes, written in the 10.9 form and
    // sent in whichever form this server takes.
    function send(host, method, path, parameters, body, clock) {
        return current(host).then(modern => {
            const values = parameters || {};
            if (!modern)
                return request(host, method, legacyPath('/Users/' + segment(userId), path), values, body, undefined, clock);
            const named = 'userId' in values || 'UserId' in values;
            return request(host, method, path, named ? values : Object.assign({ userId: userId }, values), body, undefined, clock);
        });
    }
    return { current, request: send };
}
