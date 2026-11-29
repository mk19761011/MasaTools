/**
 * パスキーの管理 (/admin/passkeys)
 *
 * このルートは functions/admin/_middleware.js の内側なので、ログイン済みのリクエストしか届かない。
 *
 *   GET    /admin/passkeys                      → { passkeys: [{ id, name, createdAt }] }
 *   POST   /admin/passkeys  { action: 'options' }          → 登録に使う challenge など
 *   POST   /admin/passkeys  { action: 'register', ... }    → 登録し、そのパスキーのセッションに切り替える
 *   DELETE /admin/passkeys?id=<ID>              最後の 1 個は削除できない
 */

import { createChallenge, readStore, register, remove, sessionCookie } from '../_lib/passkey.js';

export async function onRequest(context) {
    const { request, env } = context;
    const url = new URL(request.url);
    const method = request.method;

    if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
        return json({ error: 'method_not_allowed' }, 405, { Allow: 'GET, POST, DELETE' });
    }
    if (method !== 'GET' && request.headers.get('X-MT-Admin') !== '1') {
        return json({ error: 'forbidden', message: '管理者ページ以外からの操作は受け付けません。' }, 403);
    }

    try {
        const store = await readStore(env.ADMIN_FILES);

        if (method === 'GET') return list(store);

        if (method === 'DELETE') {
            await remove(env.ADMIN_FILES, store, url.searchParams.get('id'));
            return list(store);
        }

        const body = await request.json();
        if (body.action === 'options') {
            return json({
                challenge: await createChallenge(store, env.ADMIN_PASSWORD, 'register'),
                rpId: url.hostname,
                exclude: store.credentials.map((c) => c.id)
            });
        }
        if (body.action === 'register') {
            const credential = await register(env.ADMIN_FILES, store, env.ADMIN_PASSWORD, url, body);
            return json(summary(store), 200, {
                'Set-Cookie': await sessionCookie(store, env.ADMIN_PASSWORD, credential.id)
            });
        }
        return json({ error: 'bad_request', message: '不明な操作です。' }, 400);
    } catch (err) {
        return json({ error: 'passkey_error', message: String((err && err.message) || err) }, 400);
    }
}

function summary(store) {
    return { passkeys: store.credentials.map(({ id, name, createdAt }) => ({ id, name, createdAt })) };
}

function list(store) {
    return json(summary(store));
}

function json(body, status = 200, extraHeaders) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...(extraHeaders || {}) }
    });
}
