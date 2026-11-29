/**
 * 管理者ページのパスキー（WebAuthn）とログインセッション
 *
 * onRequest を持たないのでルートにはならない。functions/admin/ から読み込んで使う。
 *
 * 登録情報は R2 の .admin/passkeys.json に保存する（functions/admin/files/[[path]].js が
 * .admin/ を一覧・取得・書き込みのすべてで拒否する）。
 *
 *   { secret, credentials: [{ id, publicKey, alg, name, createdAt }] }
 *
 * パスキーが 1 つでもあればパスワードでは入れない。署名鍵もパスワードから secret（乱数）に
 * 切り替わるので、パスワードを知っていても Cookie は偽造できない。
 * 全端末を失ったときは、Cloudflare の管理画面で passkeys.json を削除すると初回登録に戻る。
 */

const STORE_KEY = '.admin/passkeys.json';
const COOKIE_NAME = 'mt_admin';
const SESSION_HOURS = 12;
const CHALLENGE_MINUTES = 5;
export const PASSWORD_SESSION = 'pw';   // パスキー未登録の間だけ有効なセッション
const ALG_ES256 = -7;
const ALG_RS256 = -257;
const MAX_PASSKEYS = 20;
const MAX_NAME_LENGTH = 40;

/* ---------- store ---------- */

// 読めない・壊れている場合は例外にする（「未登録」と取り違えてパスワードを復活させない）
export async function readStore(bucket) {
    const object = await bucket.get(STORE_KEY);
    if (!object) return { secret: null, credentials: [], etag: null };

    const data = await object.json();
    if (!data || typeof data.secret !== 'string' || !data.secret || !Array.isArray(data.credentials)) {
        throw new Error('passkeys.json の形式が不正です。');
    }
    return { secret: data.secret, credentials: data.credentials, etag: object.etag };
}

// 別の画面で先に変更されていたら false
async function writeStore(bucket, store, credentials) {
    const secret = store.secret || toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const body = JSON.stringify({ secret, credentials });
    const httpMetadata = { contentType: 'application/json; charset=utf-8' };

    if (store.etag) {
        const saved = await bucket.put(STORE_KEY, body, { onlyIf: { etagMatches: store.etag }, httpMetadata });
        if (!saved) return false;
    } else {
        if (await bucket.head(STORE_KEY)) return false;
        await bucket.put(STORE_KEY, body, { httpMetadata });
    }
    store.secret = secret;
    store.credentials = credentials;
    return true;
}

export function isRegistered(store) {
    return store.credentials.length > 0;
}

function signingKey(store, password) {
    return isRegistered(store) ? store.secret : password;
}

/* ---------- session ---------- */

export async function sessionCookie(store, password, subject) {
    const expiresAt = Date.now() + SESSION_HOURS * 3600 * 1000;
    const signature = await sign(signingKey(store, password), 'mt-admin-session:' + subject + ':' + expiresAt);
    return COOKIE_NAME + '=' + subject + '.' + expiresAt + '.' + signature +
        '; Path=/admin; Max-Age=' + SESSION_HOURS * 3600 +
        '; HttpOnly; Secure; SameSite=Lax';
}

export function expiredCookie() {
    return COOKIE_NAME + '=; Path=/admin; Max-Age=0; HttpOnly; Secure; SameSite=Lax';
}

export async function hasSession(request, store, password) {
    const raw = readCookie(request, COOKIE_NAME);
    if (!raw) return false;

    const [subject, expires, signature] = raw.split('.');
    const expiresAt = Number(expires);
    if (!signature || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;

    // 削除したパスキーで作ったセッションは、その場で無効になる
    const allowed = isRegistered(store)
        ? store.credentials.some((c) => c.id === subject)
        : subject === PASSWORD_SESSION;
    if (!allowed) return false;

    const expected = await sign(signingKey(store, password), 'mt-admin-session:' + subject + ':' + expiresAt);
    return equals(signature, expected);
}

function readCookie(request, name) {
    const header = request.headers.get('Cookie');
    if (!header) return null;
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq < 0) continue;
        if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
    }
    return null;
}

/* ---------- challenge ---------- */

// サーバーに状態を持たないよう、期限と署名を challenge 自体に入れる
export async function createChallenge(store, password, purpose) {
    const expiresAt = Date.now() + CHALLENGE_MINUTES * 60 * 1000;
    const payload = expiresAt + '.' + toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const signature = await sign(signingKey(store, password), 'mt-admin-challenge:' + purpose + ':' + payload);
    return toBase64Url(new TextEncoder().encode(payload + '.' + signature));
}

async function checkChallenge(store, password, purpose, challenge) {
    const [expires, nonce, signature] = new TextDecoder().decode(fromBase64Url(challenge)).split('.');
    if (!signature || !(Number(expires) > Date.now())) return false;
    const expected = await sign(signingKey(store, password), 'mt-admin-challenge:' + purpose + ':' + expires + '.' + nonce);
    return equals(signature, expected);
}

/* ---------- WebAuthn ---------- */

// 失敗の理由は画面に出すので日本語の Error にする
async function checkClientData(clientDataJSON, type, purpose, url, store, password) {
    const data = JSON.parse(new TextDecoder().decode(clientDataJSON));
    if (data.type !== type) throw new Error('操作の種類が一致しません。');
    if (data.origin !== url.origin) throw new Error('接続元が一致しません。');
    if (!(await checkChallenge(store, password, purpose, String(data.challenge || '')))) {
        throw new Error('有効期限が切れました。もう一度お試しください。');
    }
}

async function checkAuthData(authData, url) {
    if (authData.length < 37) throw new Error('認証データが不正です。');
    const rpIdHash = await sha256(new TextEncoder().encode(url.hostname));
    if (!rpIdHash.every((byte, i) => authData[i] === byte)) throw new Error('ドメインが一致しません。');
    // 0x01 = 本人の操作あり、0x04 = 指紋・顔・PIN などで本人確認済み
    if ((authData[32] & 0x05) !== 0x05) throw new Error('本人確認が行われていません。');
}

export async function register(bucket, store, password, url, body) {
    const clientDataJSON = fromBase64Url(body.clientDataJSON);
    const authData = fromBase64Url(body.authenticatorData);
    await checkClientData(clientDataJSON, 'webauthn.create', 'register', url, store, password);
    await checkAuthData(authData, url);

    // authenticatorData に含まれる ID が、送られてきた ID と同じか
    const idLength = authData.length >= 55 ? (authData[53] << 8) | authData[54] : 0;
    const id = toBase64Url(authData.slice(55, 55 + idLength));
    if (!(authData[32] & 0x40) || !idLength || id !== body.id) throw new Error('パスキーの情報が不正です。');

    const alg = Number(body.alg);
    await importPublicKey(body.publicKey, alg);   // 読めない鍵は保存しない

    if (store.credentials.some((c) => c.id === id)) throw new Error('このパスキーは登録済みです。');
    if (store.credentials.length >= MAX_PASSKEYS) throw new Error('登録できるのは ' + MAX_PASSKEYS + ' 個までです。');

    const credential = {
        id,
        publicKey: body.publicKey,
        alg,
        name: String(body.name || '').trim().slice(0, MAX_NAME_LENGTH) || 'パスキー',
        createdAt: new Date().toISOString()
    };
    if (!(await writeStore(bucket, store, [...store.credentials, credential]))) {
        throw new Error('別の画面で先に変更されています。再読み込みしてください。');
    }
    return credential;
}

export async function remove(bucket, store, id) {
    const rest = store.credentials.filter((c) => c.id !== id);
    if (rest.length === store.credentials.length) throw new Error('そのパスキーはありません。');
    // 0 個にするとパスワードログインが復活するので、最後の 1 個は消せない
    if (!rest.length) throw new Error('最後の 1 個は削除できません。先に別のパスキーを追加してください。');
    if (!(await writeStore(bucket, store, rest))) {
        throw new Error('別の画面で先に変更されています。再読み込みしてください。');
    }
}

// 成功したら使われたパスキーの ID を返す
export async function authenticate(store, password, url, body) {
    const credential = store.credentials.find((c) => c.id === body.id);
    if (!credential) throw new Error('このパスキーは登録されていません。');

    const clientDataJSON = fromBase64Url(body.clientDataJSON);
    const authData = fromBase64Url(body.authenticatorData);
    await checkClientData(clientDataJSON, 'webauthn.get', 'login', url, store, password);
    await checkAuthData(authData, url);

    const clientHash = await sha256(clientDataJSON);
    const signed = new Uint8Array(authData.length + clientHash.length);
    signed.set(authData);
    signed.set(clientHash, authData.length);

    const key = await importPublicKey(credential.publicKey, credential.alg);
    const signature = fromBase64Url(body.signature);
    const ok = credential.alg === ALG_ES256
        ? await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(signature), signed)
        : await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signed);
    if (!ok) throw new Error('署名を確認できませんでした。');
    return credential.id;
}

function importPublicKey(publicKey, alg) {
    const algorithm = alg === ALG_ES256 ? { name: 'ECDSA', namedCurve: 'P-256' }
        : alg === ALG_RS256 ? { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
        : null;
    if (!algorithm) throw new Error('対応していない形式のパスキーです。');
    return crypto.subtle.importKey('spki', fromBase64Url(publicKey), algorithm, false, ['verify']);
}

// ES256 の署名は DER 形式で届くが、WebCrypto は r と s を 32 バイトずつ並べた形を受け取る
function derToRaw(der) {
    const raw = new Uint8Array(64);
    let offset = 2;   // SEQUENCE のタグと長さ
    for (let part = 0; part < 2; part += 1) {
        if (der[offset] !== 0x02) throw new Error('署名の形式が不正です。');
        const length = der[offset + 1];
        let value = der.slice(offset + 2, offset + 2 + length);
        while (value.length > 32 && value[0] === 0) value = value.slice(1);
        if (value.length > 32) throw new Error('署名の形式が不正です。');
        raw.set(value, part * 32 + 32 - value.length);
        offset += 2 + length;
    }
    return raw;
}

/* ---------- crypto ---------- */

async function sha256(bytes) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

async function sign(secret, data) {
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const buf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 長さの違いや先頭一致から情報が漏れないよう、使い捨て鍵でハッシュしてから比較する
export async function equals(a, b) {
    const nonce = crypto.getRandomValues(new Uint8Array(32));
    const key = await crypto.subtle.importKey('raw', nonce, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const encoder = new TextEncoder();
    const [ha, hb] = await Promise.all([
        crypto.subtle.sign('HMAC', key, encoder.encode(a)),
        crypto.subtle.sign('HMAC', key, encoder.encode(b))
    ]);
    const va = new Uint8Array(ha);
    const vb = new Uint8Array(hb);
    let diff = 0;
    for (let i = 0; i < va.length; i += 1) diff |= va[i] ^ vb[i];
    return diff === 0;
}

function toBase64Url(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value) {
    const binary = atob(String(value || '').replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}
