// 외부 파일 (ticket plugin-external-files, 사용자 2026-12-15) — manifest parts.<part>.files 의 파일을 설치 때 받아 sha256 으로 검증하고, 압축이면 적은 경로만 꺼낸다.
// 캐시는 상태 폴더 agent-plugins/files/ 하나다: <sha256> 은 받은 파일, <sha256>.d/<압축 안 경로> 는 꺼낸 파일. 빌드(동기)는 받지 않고 여기서 하드링크만 한다.
// 설치 때 플러그인의 명령은 돌리지 않는다. zip 은 직접 읽고, 그 밖의 압축(tar·gz·xz·bz2)은 시스템 tar 로 캐시의 임시 폴더에 푼 뒤 일반 파일만 옮긴다 — 플러그인 폴더 밖에 쓰지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { walk } from './agentFormat.js';
/** 받는 동안 이만큼 데이터가 오지 않으면 끊는다 */
const IDLE_MS = 60_000;
/** 이 머신(OS·아키텍처)이 받는 항목인가 */
export const forHere = (f) => (!f.os || f.os === process.platform) && (!f.arch || f.arch === process.arch);
/** 플랫폼 글 — os·arch 가 없으면 any */
export const platformOf = (f) => `${f.os ?? 'any'}-${f.arch ?? 'any'}`;
const blob = (dir, sha) => path.join(dir, sha);
const unpackedDir = (dir, sha) => path.join(dir, `${sha}.d`);
/** 압축 안 경로로 쓸 수 있는가 — 절대 경로·.. ·- 로 시작하는 이름(tar 가 옵션으로 읽는다)은 버린다 */
const safeName = (n) => !!n && !n.startsWith('/') && !n.startsWith('-') && !/[\\:]/.test(n) && n.split('/').every((x) => x && x !== '.' && x !== '..');
const globRe = (g) => g.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
/** to 의 한 줄(압축 안 경로 → 플러그인 안 경로)을 names 에 맞춘다 — [압축 안 경로, 플러그인 안 경로] 쌍. 하나에 맞지 않으면 error */
export function resolveKey(key, dest, names) {
    if (!key.endsWith('/')) {
        const re = new RegExp(`^${globRe(key)}$`);
        const hits = names.filter((n) => re.test(n));
        return hits.length === 1 ? { pairs: [[hits[0], dest]], error: null } : { pairs: [], error: hits.length ? `${key} matches ${hits.length} files (${hits.slice(0, 3).join(', ')}…)` : `no ${key}` };
    }
    const re = new RegExp(`^(${globRe(key.slice(0, -1))})/(.+)$`);
    const hits = names.flatMap((n) => { const x = re.exec(n); return x ? [{ n, folder: x[1], rest: x[2] }] : []; });
    const folders = [...new Set(hits.map((h) => h.folder))];
    if (folders.length !== 1)
        return { pairs: [], error: folders.length ? `${key} matches ${folders.length} folders (${folders.slice(0, 3).join(', ')}…)` : `no ${key}` };
    return { pairs: hits.map((h) => [h.n, dest + h.rest]), error: null };
}
/** 빌드가 놓을 것 — 플러그인 안 경로 → 캐시 파일과 그 식별자(<sha256> 또는 <sha256>.d/<압축 안 경로>). 캐시에 없는 항목은 missing 에 그 to 를 */
export function cachedLinks(dir, files) {
    const links = [], missing = [];
    for (const f of files) {
        if (typeof f.to === 'string') {
            if (fs.existsSync(blob(dir, f.sha256)))
                links.push({ rel: f.to, from: blob(dir, f.sha256), id: f.sha256 });
            else
                missing.push(f.to);
            continue;
        }
        const d = unpackedDir(dir, f.sha256);
        const names = walk(d);
        for (const [key, dest] of Object.entries(f.to)) {
            const r = resolveKey(key, dest, names);
            if (r.error) {
                missing.push(dest);
                continue;
            }
            for (const [n, rel] of r.pairs)
                links.push({ rel, from: path.join(d, n), id: `${f.sha256}.d/${n}` });
        }
    }
    return { links, missing };
}
/** 하드링크 — 안 되면(다른 디스크 등) 복사 */
export function linkFile(from, to) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
        fs.linkSync(from, to);
    }
    catch {
        fs.copyFileSync(from, to);
        fs.chmodSync(to, 0o755);
    }
}
/** manifest 의 모든 part 에서 이 머신이 받을 항목 — part 를 끄고 켜는 것은 빌드(동기)라 켜지 않은 part 의 것도 받는다 */
export const wantedFiles = (m) => Object.values(m.parts).flatMap((p) => (p.files ?? []).filter(forHere));
/** 받기·검증·꺼내기 — 캐시에 있는 것은 건너뛴다. 실패하면 사유를 던진다(설치하지 않는다). log 는 받기 시작을 알린다 */
export async function fetchFiles(m, dir, log = () => { }) {
    for (const f of wantedFiles(m)) {
        if (!fs.existsSync(blob(dir, f.sha256))) {
            log(`downloading ${f.url}`);
            await download(f.url, f.sha256, dir);
        }
        if (typeof f.to !== 'string' && cachedLinks(dir, [f]).missing.length)
            await unpack(f, f.to, dir); // 다 꺼내 두었으면 압축을 다시 읽지 않는다
    }
}
const why = (e) => { const c = e.cause; return c?.code ?? c?.message ?? e.message; };
async function download(url, sha, dir) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.tmp-${randomUUID().slice(0, 8)}`);
    const ac = new AbortController();
    let timer;
    const idle = () => { clearTimeout(timer); timer = setTimeout(() => ac.abort(new Error(`no data for ${IDLE_MS / 1000}s`)), IDLE_MS); };
    try {
        idle();
        const h = createHash('sha256');
        try {
            const res = await fetch(url, { signal: ac.signal });
            if (!res.ok || !res.body)
                throw new Error(`HTTP ${res.status}`);
            const fh = await fs.promises.open(tmp, 'w');
            try {
                for await (const chunk of res.body) {
                    idle();
                    h.update(chunk);
                    await fh.write(chunk);
                }
            }
            finally {
                await fh.close();
            }
        }
        catch (e) {
            throw new Error(`could not download ${url}: ${why(e)}`);
        }
        const got = h.digest('hex');
        if (got !== sha)
            throw new Error(`${url}: sha256 is ${got}, the manifest says ${sha}`);
        fs.chmodSync(tmp, 0o755);
        fs.renameSync(tmp, blob(dir, sha));
    }
    finally {
        clearTimeout(timer);
        fs.rmSync(tmp, { force: true });
    }
}
/** 압축에서 to 에 적은 것을 <sha256>.d/ 로 꺼낸다 — 이미 꺼낸 것은 건너뛴다. 맞는 것이 없거나 여럿이거나 일반 파일이 아니면 던진다 */
async function unpack(f, to, dir) {
    const file = blob(dir, f.sha256), out = unpackedDir(dir, f.sha256);
    const zip = isZip(file) ? zipEntries(fs.readFileSync(file)) : null;
    const tn = zip ? null : await tarNames(file);
    const names = zip ? [...zip.entries.keys()] : [...tn.keys()];
    const want = new Set();
    for (const [key, dest] of Object.entries(to)) {
        const r = resolveKey(key, dest, names.filter(safeName));
        if (r.error)
            throw new Error(`${f.url}: ${r.error} in the archive`);
        for (const [n] of r.pairs)
            want.add(n);
    }
    const todo = [...want].filter((n) => !fs.existsSync(path.join(out, n)));
    if (!todo.length)
        return;
    const tmp = path.join(dir, `.tmp-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
        if (zip)
            for (const n of todo) {
                const e = zip.entries.get(n);
                if (e.link)
                    throw new Error(`${f.url}: ${n} is a link, not a file`);
                const p = path.join(tmp, n);
                fs.mkdirSync(path.dirname(p), { recursive: true });
                fs.writeFileSync(p, zip.read(e));
            }
        else
            await tarExtract(file, tmp, todo.map((n) => tn.get(n)));
        for (const n of todo) {
            const p = path.join(tmp, n);
            if (!fs.lstatSync(p, { throwIfNoEntry: false })?.isFile())
                throw new Error(`${f.url}: ${n} is not a regular file in the archive`);
            fs.chmodSync(p, 0o755);
            fs.mkdirSync(path.dirname(path.join(out, n)), { recursive: true });
            fs.renameSync(p, path.join(out, n));
        }
    }
    finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}
function isZip(file) {
    const fd = fs.openSync(file, 'r');
    try {
        const b = Buffer.alloc(4);
        fs.readSync(fd, b, 0, 4, 0);
        return b.readUInt32LE(0) === 0x04034b50 || b.readUInt32LE(0) === 0x06054b50;
    }
    finally {
        fs.closeSync(fd);
    }
}
/** zip 의 중앙 디렉터리 — 폴더 항목은 뺀다. zip64 는 받지 않는다 */
function zipEntries(buf) {
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--)
        if (buf.readUInt32LE(i) === 0x06054b50) {
            eocd = i;
            break;
        }
    if (eocd < 0)
        throw new Error('not a zip file');
    const count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdOff === 0xffffffff)
        throw new Error('zip64 archives are not supported');
    const entries = new Map();
    for (let p = cdOff, i = 0; i < count; i++) {
        if (buf.readUInt32LE(p) !== 0x02014b50)
            throw new Error('broken zip central directory');
        const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
        const name = buf.toString('utf8', p + 46, p + 46 + nlen).replace(/^\.\//, '');
        const unix = buf.readUInt8(p + 5) === 3, mode = buf.readUInt32LE(p + 38) >>> 16;
        if (!name.endsWith('/'))
            entries.set(name, { off: buf.readUInt32LE(p + 42), csize: buf.readUInt32LE(p + 20), method: buf.readUInt16LE(p + 10), link: unix && (mode & 0o170000) === 0o120000 });
        p += 46 + nlen + elen + clen;
    }
    const read = (e) => {
        const start = e.off + 30 + buf.readUInt16LE(e.off + 26) + buf.readUInt16LE(e.off + 28);
        const data = buf.subarray(start, start + e.csize);
        if (e.method === 0)
            return data;
        if (e.method === 8)
            return zlib.inflateRawSync(data);
        throw new Error(`zip compression method ${e.method} is not supported`);
    };
    return { entries, read };
}
/** 시스템 tar — 실패하면 stderr 의 마지막 줄로 던진다 */
function tar(args) {
    return new Promise((resolve, reject) => {
        const child = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let out = '', err = '';
        child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
        child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
        child.once('error', (e) => reject(new Error(e.code === 'ENOENT' ? 'cannot unpack: tar is not installed' : `cannot unpack: ${e.message}`)));
        child.once('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`tar: ${err.trim().split('\n').pop() || `exit ${code}`}`))));
    });
}
/** tar 의 파일 이름(./ 를 뗀 것, 폴더 항목은 뺀다) → tar 에 다시 넘길 원래 이름 */
async function tarNames(file) {
    const names = new Map();
    for (const l of (await tar(['-tf', file])).split('\n'))
        if (l && !l.endsWith('/'))
            names.set(l.replace(/^\.\//, ''), l);
    return names;
}
async function tarExtract(file, into, members) {
    const list = `${into}.list`;
    fs.writeFileSync(list, members.join('\n') + '\n');
    try {
        await tar(['-xf', file, '--no-same-owner', '-C', into, '-T', list]);
    }
    finally {
        fs.rmSync(list, { force: true });
    }
}
/** 설치한 플러그인이 가리키지 않는 캐시를 지운다 — keep 은 쓰는 sha256. 막 받아 아직 설치하지 않은 것을 지키려고 graceMs 안에 바뀐 것은 남긴다 */
export function gcFiles(dir, keep, graceMs) {
    let names;
    try {
        names = fs.readdirSync(dir);
    }
    catch {
        return [];
    }
    const now = Date.now(), gone = [];
    for (const n of names) {
        if (keep.has(n.replace(/\.d$/, '')))
            continue;
        const p = path.join(dir, n);
        try {
            if (now - fs.statSync(p).mtimeMs < graceMs)
                continue;
        }
        catch {
            continue;
        }
        fs.rmSync(p, { recursive: true, force: true });
        gone.push(n);
    }
    return gone;
}
