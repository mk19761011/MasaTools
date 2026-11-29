/**
 * Login gate for /admin/*  (Cloudflare Pages Functions middleware)
 *
 * /admin/ 配下へのリクエストは必ずここを通る。
 * ログインするまで、静的ファイル（HTML・APK・画像など）は一切返さない。
 *
 * ログイン方法はパスキー。パスキーが 1 つも無い間だけ、初回登録のためにパスワードで入れる。
 * 登録情報とセッションの扱いは functions/_lib/passkey.js を参照。
 *
 * Bindings expected on the Pages project:
 *   ADMIN_PASSWORD  シークレット（Cloudflare ダッシュボードの環境変数で設定する）
 *   ADMIN_FILES     R2 bucket binding
 */

import {
    PASSWORD_SESSION, authenticate, createChallenge, equals, expiredCookie,
    hasSession, isRegistered, readStore, sessionCookie
} from '../_lib/passkey.js';

// パスキーはドメインに紐づくので、プレビュー用 URL などは本番の URL へ送る
const CANONICAL_HOST = 'masatools.pages.dev';
const LOCAL_HOSTS = ['localhost', '127.0.0.1'];

export async function onRequest(context) {
    const { request, env, next } = context;
    const url = new URL(request.url);
    const password = env.ADMIN_PASSWORD;

    if (url.hostname !== CANONICAL_HOST && !LOCAL_HOSTS.includes(url.hostname)) {
        return redirectTo('https://' + CANONICAL_HOST + url.pathname + url.search);
    }

    if (!password || !env.ADMIN_FILES) {
        return htmlResponse(setupPage(), 503);
    }

    if (url.pathname === '/admin/logout') {
        const res = redirectTo('/admin/');
        res.headers.append('Set-Cookie', expiredCookie());
        return res;
    }

    let store;
    try {
        store = await readStore(env.ADMIN_FILES);
    } catch {
        return htmlResponse(unavailablePage(), 503);
    }
    const registered = isRegistered(store);

    if (url.pathname === '/admin/login' && request.method === 'POST') {
        // パスキーを登録した後は、パスワードは受け付けない
        if (registered) return redirectTo('/admin/');

        const form = await request.formData();
        const supplied = String(form.get('password') || '');
        const target = safeTarget(form.get('next'));

        if (await equals(supplied, password)) {
            const res = redirectTo(target);
            res.headers.append('Set-Cookie', await sessionCookie(store, password, PASSWORD_SESSION));
            return res;
        }

        // 総当たりを少しだけ遅くする
        await new Promise((resolve) => setTimeout(resolve, 700));
        return htmlResponse(passwordPage(target, true), 401);
    }

    if (url.pathname === '/admin/login/options' && request.method === 'POST') {
        return jsonResponse({
            challenge: await createChallenge(store, password, 'login'),
            rpId: url.hostname
        });
    }

    if (url.pathname === '/admin/login/verify' && request.method === 'POST') {
        try {
            if (!registered) throw new Error('パスキーが登録されていません。');
            const id = await authenticate(store, password, url, await request.json());
            return jsonResponse({ ok: true }, 200, { 'Set-Cookie': await sessionCookie(store, password, id) });
        } catch (err) {
            return jsonResponse({ message: String((err && err.message) || err) }, 401);
        }
    }

    if (!(await hasSession(request, store, password))) {
        const target = safeTarget(url.pathname + url.search);
        return htmlResponse(registered ? passkeyPage(target) : passwordPage(target, false), 401);
    }

    const res = await next();
    const guarded = new Response(res.body, res);
    guarded.headers.set('X-Robots-Tag', 'noindex, nofollow');
    guarded.headers.set('Cache-Control', 'private, no-store');
    return guarded;
}

/* ---------- helpers ---------- */

// オープンリダイレクト防止：/admin/ 配下のパスしか受け付けない
function safeTarget(value) {
    const path = String(value || '');
    if (!path.startsWith('/admin/') || path.startsWith('/admin//')) return '/admin/';
    if (path.startsWith('/admin/login') || path.startsWith('/admin/logout')) return '/admin/';
    return path;
}

function redirectTo(location) {
    return new Response(null, {
        status: 303,
        headers: { Location: location, 'Cache-Control': 'no-store' }
    });
}

function jsonResponse(body, status = 200, extraHeaders) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...(extraHeaders || {})
        }
    });
}

function htmlResponse(body, status) {
    return new Response(body, {
        status,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Robots-Tag': 'noindex, nofollow',
            'Referrer-Policy': 'no-referrer'
        }
    });
}

function escapeHtml(value) {
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(value).replace(/[&<>"']/g, (c) => map[c]);
}

/* ---------- pages ---------- */

function shell(title, inner) {
    const css = [
        ':root{--bg:#f3f7fb;--bg-soft:#edf4f6;--text:#1f2937;--muted:#5f6f82;--line:rgba(30,41,59,.12);--accent:#2563eb;--accent-dark:#1d4ed8;--shadow:0 18px 50px rgba(15,23,42,.10)}',
        '*{box-sizing:border-box}',
        'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Hiragino Sans","Hiragino Kaku Gothic ProN","Yu Gothic",Meiryo,sans-serif;color:var(--text);line-height:1.75;font-size:17px;background:radial-gradient(circle at 12% 8%,rgba(37,99,235,.13),transparent 30%),radial-gradient(circle at 88% 0%,rgba(20,184,166,.16),transparent 28%),linear-gradient(135deg,var(--bg),var(--bg-soft))}',
        '.box{width:min(100%,420px);background:rgba(255,255,255,.86);border:1px solid var(--line);border-radius:22px;padding:32px 30px;box-shadow:var(--shadow)}',
        '.mark{width:38px;height:38px;border-radius:12px;background:linear-gradient(135deg,var(--accent),#14b8a6);box-shadow:0 10px 24px rgba(37,99,235,.24);margin-bottom:16px}',
        'h1{margin:0 0 6px;font-size:22px;letter-spacing:-.02em}',
        'p{margin:0 0 20px;color:var(--muted);font-size:15px}',
        'label{display:block;font-size:14px;font-weight:700;margin-bottom:7px}',
        'input[type=password]{width:100%;min-height:48px;padding:0 14px;font-size:16px;border-radius:12px;border:1px solid var(--line);background:#fff;color:var(--text)}',
        'input[type=password]:focus{outline:2px solid rgba(37,99,235,.45);outline-offset:1px}',
        'button{width:100%;min-height:48px;margin-top:16px;border:0;border-radius:12px;font-size:16px;font-weight:700;color:#fff;cursor:pointer;background:linear-gradient(135deg,var(--accent),var(--accent-dark))}',
        'button:disabled{opacity:.55;cursor:default}',
        '.error{margin:0 0 16px;padding:11px 14px;border-radius:12px;font-size:14px;color:#991b1b;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.28)}',
        '.error[hidden]{display:none}',
        '.back{display:block;margin-top:20px;font-size:14px;color:var(--muted);text-align:center}',
        'code{font-size:13px;background:rgba(30,41,59,.07);padding:2px 6px;border-radius:6px}'
    ].join('');

    return '<!DOCTYPE html>\n<html lang="ja">\n<head>\n' +
        '<meta charset="UTF-8">\n' +
        '<meta name="viewport" content="width=device-width, initial-scale=1.0">\n' +
        '<meta name="robots" content="noindex, nofollow">\n' +
        '<title>' + title + ' | MasaTools</title>\n' +
        '<style>' + css + '</style>\n' +
        '</head>\n<body>\n<main class="box">\n' + inner + '\n</main>\n</body>\n</html>\n';
}

function passwordPage(target, failed) {
    return shell('管理者ページ',
        '<div class="mark" aria-hidden="true"></div>' +
        '<h1>管理者ページ</h1>' +
        '<p>パスキーが未登録です。初回の登録のため、パスワードを入力してください。</p>' +
        (failed ? '<p class="error">パスワードが違います。</p>' : '') +
        '<form method="POST" action="/admin/login">' +
        '<input type="hidden" name="next" value="' + escapeHtml(target) + '">' +
        '<label for="password">パスワード</label>' +
        '<input id="password" name="password" type="password" autocomplete="current-password" autofocus required>' +
        '<button type="submit">ログイン</button>' +
        '</form>' +
        '<a class="back" href="/fiwi4mz8sba/">MasaTools トップへ戻る</a>'
    );
}

// ログイン画面にそのまま埋め込むブラウザ側のスクリプト
const LOGIN_SCRIPT = `
(function () {
    var button = document.getElementById('passkey');
    var error = document.getElementById('error');

    function decode(value) {
        var binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
        return Uint8Array.from(binary, function (c) { return c.charCodeAt(0); });
    }
    function encode(buffer) {
        var binary = String.fromCharCode.apply(null, new Uint8Array(buffer));
        return btoa(binary).replace(/[+]/g, '-').replace(/[/]/g, '_').replace(/=+$/, '');
    }
    function post(path, body) {
        return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
            .then(function (res) {
                return res.json().then(function (data) {
                    if (!res.ok) throw new Error(data.message);
                    return data;
                });
            });
    }
    function fail(message) {
        button.disabled = false;
        error.textContent = message;
        error.hidden = false;
    }

    button.addEventListener('click', function () {
        error.hidden = true;
        if (!window.PublicKeyCredential) return fail('このブラウザはパスキーに対応していません。');
        button.disabled = true;
        post('/admin/login/options')
            .then(function (options) {
                return navigator.credentials.get({
                    publicKey: { challenge: decode(options.challenge), rpId: options.rpId, userVerification: 'required' }
                });
            })
            .then(function (credential) {
                return post('/admin/login/verify', {
                    id: credential.id,
                    clientDataJSON: encode(credential.response.clientDataJSON),
                    authenticatorData: encode(credential.response.authenticatorData),
                    signature: encode(credential.response.signature)
                });
            })
            .then(function () { location.replace(button.getAttribute('data-next')); })
            .catch(function (err) {
                fail(err.name === 'NotAllowedError' ? 'ログインを中止しました。' : 'ログインできませんでした。' + err.message);
            });
    });
})();
`;

function passkeyPage(target) {
    return shell('管理者ページ',
        '<div class="mark" aria-hidden="true"></div>' +
        '<h1>管理者ページ</h1>' +
        '<p>このページは非公開です。登録済みのパスキー（指紋・顔認証・PIN など）でログインしてください。</p>' +
        '<p class="error" id="error" role="alert" hidden></p>' +
        '<button type="button" id="passkey" data-next="' + escapeHtml(target) + '" autofocus>パスキーでログイン</button>' +
        '<a class="back" href="/fiwi4mz8sba/">MasaTools トップへ戻る</a>' +
        '<script>' + LOGIN_SCRIPT + '</script>'
    );
}

function setupPage() {
    return shell('設定が未完了です',
        '<div class="mark" aria-hidden="true"></div>' +
        '<h1>設定が未完了です</h1>' +
        '<p>Cloudflare Pages のプロジェクト設定で、シークレット <code>ADMIN_PASSWORD</code> と R2 バインディング <code>ADMIN_FILES</code> を登録してください。登録するまで、このページは開けません。</p>' +
        '<a class="back" href="/fiwi4mz8sba/">MasaTools トップへ戻る</a>'
    );
}

function unavailablePage() {
    return shell('一時的に利用できません',
        '<div class="mark" aria-hidden="true"></div>' +
        '<h1>一時的に利用できません</h1>' +
        '<p>ログイン情報を読み込めませんでした。時間をおいて再読み込みしてください。続く場合は、R2 の <code>.admin/passkeys.json</code> を確認してください。</p>' +
        '<a class="back" href="/fiwi4mz8sba/">MasaTools トップへ戻る</a>'
    );
}
