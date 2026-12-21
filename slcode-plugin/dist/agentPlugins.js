// 에이전트 플러그인의 상태 폴더와 명령 (ticket slcode-agent-plugin, 설계 ws docs/report/slcode-agent-plugin-survey.md).
// $SLCODE_DIR/agent-plugins/{installed/<이름>, config.json, build/<식별자>, export, data}. config.json 은 slcode 내부 파일이다 — 임시 파일 + rename,
// 쓰는 명령은 config.lock 을 쥔다. 설치는 원하는 상태를 적는 것이라 같은 원본을 몇 번 add 해도 결과가 같다.
// 세션에 싣기: 세션 폴더의 agent-plugins/<이름> 링크가 그 세션이 쓰는 빌드를 가리킨다. SDK 에는 링크 경로를 넘기므로, 다시 싣기는 링크를 새 빌드로
// 바꾸고 SDK reloadPlugins() 를 부르는 것이다. 정리(gc)는 config 의 마지막 빌드와 세션·export 링크가 가리키지 않는 빌드를 지운다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { aliasErrors, buildId, commandErrors, commandFiles, compat, HARNESSES, MANIFEST, parseAssignment, partRoot, readManifest, resolveValues, sourceFiles, sourceHash, valuesString, userValues, walk, whenText } from './agentFormat.js';
import { BUILD_FILES, ensureBuild, incomplete } from './agentBuild.js';
import { fetchFiles, gcFiles } from './externalFiles.js';
import { buildPartCommands } from './agentHooks.js';
import { acquireLock, releaseLock } from './lock.js';
import { defaultStateDir } from './paths.js';
import { exportTo, refreshExport, unexport, withPartConditions, EXPORT_HARNESSES } from './agentExport.js';
import { checkScripts } from './scriptCheck.js';
import { addonDir, assemble, dependentsOf, rootOf } from './agentAddons.js';
import { ensureLauncher, PLUGIN_VERSION } from './launcher.js';
import { fetchGithub, githubSource } from './githubFetch.js';
export const AGENT_DIR = 'agent-plugins';
/** 세션 폴더 안의 링크 폴더 — agent-plugins/<이름> → build/<식별자>/claude/<이름> (Codex 는 build/<식별자>/codex, 다시 실은 skill 의 빌드는 <이름>@skills) */
export const SESSION_LINKS = 'agent-plugins';
/** 아무도 가리키지 않아도 이만큼은 남긴다 — 세션이 막 빌드하고 아직 링크를 걸지 않은 틈 */
const GC_GRACE_MS = 10 * 60_000;
export function agentPaths(stateDir = defaultStateDir()) {
    const dir = path.join(stateDir, AGENT_DIR);
    return { dir, installed: path.join(dir, 'installed'), addons: path.join(dir, 'addons'), config: path.join(dir, 'config.json'), lock: path.join(dir, 'config.lock'), build: path.join(dir, 'build'), export: path.join(dir, 'export'), data: path.join(dir, 'data'), files: path.join(dir, 'files'), sessionsDir: path.join(stateDir, 'sessions') };
}
/** 그 플러그인을 이 층으로 싣는가 */
export const loadsPlugin = (p, name) => p.plugins[name]?.on ?? p.rest;
/** 그 플러그인의 이 층 값 (on 은 뺀다) */
export function profileValues(p, name) {
    const v = p.plugins[name];
    return v ? { parts: v.parts, options: v.options } : undefined;
}
/** 상태 폴더 형식 판 (ticket slcode-plugin-split) — 한 머신의 여러 slcode-plugin 사본(slcode·superlite-for-agents 가 넣어 간 것)이 같은 상태 폴더를 쓴다.
 *  형식은 하위호환으로만 바꾸고(칸 더하기), 옛 사본이 읽지 못하게 바꿀 때만 올린다. 이 판보다 높은 상태 폴더에는 쓰지 않는다 */
export const STATE_FORMAT = 1;
export function readConfig(ap) {
    try {
        const j = JSON.parse(fs.readFileSync(ap.config, 'utf8'));
        if (j && typeof j.plugins === 'object' && !Array.isArray(j.plugins))
            return j;
    }
    catch { }
    return { plugins: {} };
}
export function writeConfig(ap, c) {
    const f = c.format;
    if (typeof f === 'number' && f > STATE_FORMAT)
        throw new Error(`agent plugin state ${ap.dir} is format ${f} — this slcode-plugin ${PLUGIN_VERSION} knows up to ${STATE_FORMAT}; update slcode or superlite`);
    c.format = STATE_FORMAT;
    fs.mkdirSync(ap.dir, { recursive: true, mode: 0o700 });
    const tmp = `${ap.config}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2));
    fs.renameSync(tmp, ap.config);
}
export async function locked(ap, fn) {
    fs.mkdirSync(ap.dir, { recursive: true, mode: 0o700 });
    const l = await acquireLock(ap.lock, process.pid, 10_000);
    if (!l.ok)
        throw new Error(`agent plugin config is locked by pid ${l.holder}`);
    try {
        return fn();
    }
    finally {
        releaseLock(ap.lock);
    }
}
/** 옛 판의 설정에서 이 판에 맞는 값만 */
function prune(v, m) {
    const parts = Object.fromEntries(Object.entries(v?.parts ?? {}).filter(([k, x]) => k in m.parts && !m.parts[k].required && typeof x === 'boolean'));
    const options = Object.fromEntries(Object.entries(v?.options ?? {}).filter(([k, x]) => k in m.options && typeof x === m.options[k].type));
    return { parts, options };
}
/** 폴더를 통째로 바꾼다 — 새 것을 옆에 만든 뒤 옛 것을 치우고 옮긴다 */
function replaceDir(target, fill) {
    const tmp = `${target}.tmp-${randomUUID().slice(0, 8)}`, old = `${target}.old-${randomUUID().slice(0, 8)}`;
    fs.mkdirSync(tmp, { recursive: true });
    try {
        fill(tmp);
    }
    catch (e) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw e;
    }
    if (fs.existsSync(target))
        fs.renameSync(target, old);
    fs.renameSync(tmp, target);
    fs.rmSync(old, { recursive: true, force: true });
}
const SESSION_HARNESSES = ['claude', 'codex'];
/** 기본 설정으로 하네스마다 빌드해 e.builds 에 적는다 — 결과는 Claude 빌드 */
function defaultBuild(ap, name, e, addons = {}) {
    const inst = path.join(ap.installed, name);
    const s = assemble(ap, name, e, addons);
    const r = resolveValues(s.m, [s.values]);
    for (const h of SESSION_HARNESSES)
        e.builds[h] = ensureBuild(ap.build, inst, s.m, r, s.hash, h, true).id;
    return ensureBuild(ap.build, inst, s.m, r, s.hash, 'claude');
}
/** 호환 등급과 하네스별 빠지는 것 — 애드온의 part 까지(빌드와 같은 범위). 저장하지 않고 부를 때마다 센다 (ticket plugin-compat-grade) */
const gradeOf = (ap, name, e, addons) => compat(e.dir ?? path.join(ap.installed, name), assemble(ap, name, e, addons).m);
const leftOutNotes = (name, s) => s.addons.filter((a) => !a.on).map((a) => `${name}: addon ${a.name} left out: ${a.why}`);
/** 리빌드 뒤 export 를 새 빌드로 — 실패는 결과의 notes 로 (리빌드를 막지 않는다) */
function refreshExports(ap, name, e, env) {
    if (!e.exports?.length)
        return undefined;
    return e.exports.map((h) => refreshExport(ap, name, e, h, env));
}
const exportedNames = (c, h) => Object.entries(c.plugins).filter(([, e]) => e.exports?.includes(h)).map(([n]) => n);
/** export 한 플러그인이 있으면 훅 명령의 고정 런처를 이 사본 기준으로 맞춘다 (launcher.ts) — CLI 명령과 세션 시작 때. 사본의 node 가 바뀌어도 다음 실행에 고쳐진다 */
export function refreshLauncher(ap, c = readConfig(ap)) {
    if (Object.values(c.plugins).some((e) => e.exports?.length))
        ensureLauncher(ap.dir);
}
/** 마지막 Claude 빌드가 esbuild·외부 파일을 받지 못해 무엇을 뺀 것인가 — 같은 원본을 다시 add 하면 다시 만들어 본다 */
const toolMissing = (ap, e) => { try {
    return incomplete(JSON.parse(fs.readFileSync(path.join(ap.build, e.builds.claude ?? '-', BUILD_FILES.report), 'utf8')));
}
catch {
    return false;
} };
/** 명령 검사 (ticket slcode-agent-plugin-command) — skill 별칭(aliasErrors), 이름(commandErrors)과 COMMAND 파일의 꼴(묶어 한 번 싣는다)을 모든 part 에서 본다. 틀리면 던진다(플러그인 적용 실패, 사용자 결정 2026-11-02).
 *  esbuild 를 받지 못하면 꼴 검사는 건너뛴다 — 빌드가 그 명령을 빼고 다음 add 때 다시 받아 본다 */
function checkCommands(src, m, tools) {
    const errors = [...aliasErrors(src, m), ...commandErrors(src, m)];
    if (!errors.length) {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slcode-cmd-check-'));
        try {
            for (const part of Object.keys(m.parts)) {
                const root = partRoot(src, m, part);
                const r = buildPartCommands(path.join(root, part), part, commandFiles(root, part).commands, tmp, [], tools);
                if (!r.missing)
                    errors.push(...r.failed);
            }
        }
        finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }
    if (errors.length)
        throw new Error(`${m.name}: agent plugin commands or skill aliases are invalid —\n  ${errors.join('\n  ')}`);
}
/** 원본 파일을 폴더로 복사한다 — sourceFiles 만 */
function installTo(target, abs, m) {
    replaceDir(target, (tmp) => {
        for (const rel of sourceFiles(abs, m)) {
            const to = path.join(tmp, rel);
            fs.mkdirSync(path.dirname(to), { recursive: true });
            fs.copyFileSync(path.join(abs, rel), to);
            fs.chmodSync(to, fs.statSync(path.join(abs, rel)).mode & 0o777);
        }
        for (const p of Object.keys(m.parts))
            fs.mkdirSync(path.join(tmp, p), { recursive: true }); // 빈 part 폴더도 — 막 만든 빈 템플릿의 설치본이 원본과 같은 꼴이게 (ticket plugin-editor)
    });
}
/** 원본을 installed/<이름>/ 에 복사한다(애드온은 addons/<이름>/). 내용 해시가 같으면 아무것도 하지 않는다. 새 판이면 기본 설정(맞는 값만 남긴다)으로 다시 빌드한다.
 *  manifest 가 없거나 깨졌으면 던진다. 베이스를 새 판으로 바꾸면 조건이 맞지 않는 애드온만 빌드에서 빠지고 leftOut 에 사유가 남는다.
 *  src 가 GitHub 주소면 agent-plugins/fetch/ 에 받아 설치하고 받은 폴더는 지운다(ticket slcode-plugin-manager-add). expect 는 update 가 주는 이름 — manifest 이름이 다르면 던진다.
 *  check 는 설치할 폴더를 잠금 전에 받는다 — 던지면 설치하지 않는다(cli --strict 의 검사, ticket plugin-editor) */
export async function addPlugin(src, stateDir, env = process.env, expect, check) {
    const gh = githubSource(src);
    if (!gh) {
        const abs = path.resolve(src);
        if (!fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory())
            throw new Error(`no folder ${abs}`); // 옮기거나 지운 원본을 update 할 때
        await check?.(abs);
        return addFrom(abs, abs, stateDir, env, expect);
    }
    const tmp = path.join(agentPaths(stateDir).dir, 'fetch', randomUUID());
    try {
        const got = await fetchGithub(gh, tmp, env);
        await check?.(got);
        return await addFrom(got, src.trim(), stateDir, env, expect);
    }
    finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}
/** 기록된 출처(source)에서 다시 가져온다 — 주소면 다시 받고 폴더면 다시 복사한다. 내용이 같으면 changed false (ticket slcode-plugin-manager-add) */
export async function updatePlugin(name, stateDir, env = process.env, check) {
    const c = readConfig(agentPaths(stateDir));
    const e = c.plugins[name] ?? c.addons?.[name];
    if (!e)
        throw new Error(`no agent plugin ${name}`);
    return addPlugin(e.source, stateDir, env, name, check);
}
/** abs 는 manifest 가 있는 폴더, source 는 config 에 적을 출처 */
async function addFrom(abs, source, stateDir, env, expect) {
    const m = readManifest(abs);
    if (expect && m.name !== expect)
        throw new Error(`${source} now holds ${m.name}, not ${expect}`);
    const hash = sourceHash(abs, m);
    const ap = agentPaths(stateDir);
    // 외부 파일은 잠금 밖에서 받는다(오래 걸린다) — 받지 못하거나 sha256 이 다르면 설치하지 않는다. 캐시에 있으면 건너뛴다
    await fetchFiles(m, ap.files, (l) => { if (process.stderr.isTTY)
        process.stderr.write(`${l}\n`); });
    const r = await locked(ap, () => {
        const c = readConfig(ap);
        if (m.addon)
            return addAddon(ap, c, abs, source, m, hash, env);
        if (c.addons?.[m.name])
            throw new Error(`${m.name} is installed as an addon of ${c.addons[m.name].base} (slcode plugin remove ${m.name} first)`);
        const prev = c.plugins[m.name];
        const inst = path.join(ap.installed, m.name);
        if (prev && prev.hash === hash && fs.existsSync(path.join(inst, MANIFEST)) && !toolMissing(ap, prev)) {
            if (prev.source !== source) {
                prev.source = source;
                writeConfig(ap, c);
            } // 마지막 add 의 출처를 update 가 따른다
            return { name: m.name, version: prev.version, changed: false, ...gradeOf(ap, m.name, prev, c.addons), build: prev.builds.claude ?? null };
        }
        checkCommands(abs, m, path.join(ap.dir, 'tools'));
        fs.mkdirSync(ap.installed, { recursive: true });
        installTo(inst, abs, m);
        const e = { ...prev, version: m.version, hash, source, installedAt: Date.now(), values: prune(prev?.values, m), builds: {}, ...(prev?.exports?.length ? { exports: prev.exports } : {}) };
        defaultBuild(ap, m.name, e, c.addons);
        c.plugins[m.name] = e;
        writeConfig(ap, c);
        const exports = refreshExports(ap, m.name, e, env);
        const leftOut = leftOutNotes(m.name, assemble(ap, m.name, e, c.addons));
        return { name: m.name, version: m.version, changed: true, ...gradeOf(ap, m.name, e, c.addons), build: e.builds.claude ?? null, ...(leftOut.length ? { leftOut } : {}), ...(exports ? { exports } : {}) };
    });
    gcBuilds(stateDir);
    return r;
}
/** 애드온 add — 베이스가 없거나, 판 조건이 맞지 않거나, 이름이 겹치면 던진다. 합쳐질 플러그인을 다시 빌드한다 */
function addAddon(ap, c, abs, source, m, hash, env) {
    const spec = m.addon;
    const addons = c.addons ?? {};
    if (c.plugins[m.name])
        throw new Error(`${m.name} is installed as a plugin (slcode plugin remove ${m.name} first)`);
    const prev = addons[m.name];
    const entry = { version: m.version, hash, source, installedAt: Date.now(), base: spec.base, range: spec.version, values: prune(prev?.values, m) };
    // 새 것을 맨 뒤에 두고 미리 합친다 — 이미 있는 애드온과 겹치면 새 것이 빠져 거절된다
    const { [m.name]: _old, ...others } = addons;
    const trial = { ...others, [m.name]: entry };
    const root = rootOf(m.name, c, trial);
    if (!root)
        throw new Error(`${m.name} needs base ${spec.base}, which is not installed (or the addons make a cycle)`);
    const e = c.plugins[root];
    if (prev && prev.hash === hash && prev.base === spec.base && fs.existsSync(addonDir(ap, m.name)) && !toolMissing(ap, e)) {
        if (prev.source !== source) {
            prev.source = source;
            writeConfig(ap, c);
        }
        return { name: m.name, version: prev.version, changed: false, ...gradeOf(ap, root, e, addons), build: e.builds.claude ?? null, base: root };
    }
    const seen = assemble(ap, root, e, trial, (n) => (n === m.name ? abs : addonDir(ap, n)));
    const me = seen.addons.find((a) => a.name === m.name);
    if (!me.on)
        throw new Error(`cannot add ${m.name}: ${me.why}`);
    checkCommands(abs, seen.m, path.join(ap.dir, 'tools'));
    fs.mkdirSync(ap.addons, { recursive: true });
    installTo(addonDir(ap, m.name), abs, m);
    c.addons = { ...addons, [m.name]: entry }; // 갱신이면 설치 순서를 그대로 둔다
    defaultBuild(ap, root, e, c.addons);
    writeConfig(ap, c);
    const exports = refreshExports(ap, root, e, env);
    const leftOut = leftOutNotes(root, assemble(ap, root, e, c.addons));
    return { name: m.name, version: m.version, changed: true, ...gradeOf(ap, root, e, c.addons), build: e.builds.claude ?? null, base: root, ...(leftOut.length ? { leftOut } : {}), ...(exports ? { exports } : {}) };
}
/** 프로필에 남은 그 플러그인의 part·옵션 값을 지운다 — 애드온을 제거할 때. 다시 설치하면 옛 값이 되살아나지 않게 */
function forgetInProfiles(c, plugin, keys) {
    for (const p of Object.values((c.profiles ?? {}))) {
        const v = p.plugins?.[plugin];
        if (v)
            for (const k of keys) {
                if (v.parts)
                    delete v.parts[k];
                if (v.options)
                    delete v.options[k];
            }
    }
}
/** 원본·설정 항목·export 를 지운다. 없으면 성공 (removed false). export 를 먼저 해제한다 — 링크가 사라진 빌드를 가리키면 하네스가 오류를 낸다.
 *  이름이 애드온이면 그 애드온만 지우고 베이스를 다시 빌드한다. 의존하는 애드온이 있으면 cascade 없이는 던지고, cascade 면 함께 지운다 */
export async function removePlugin(name, stateDir, env = process.env, cascade = false) {
    const ap = agentPaths(stateDir);
    const r = await locked(ap, () => {
        const c = readConfig(ap);
        const addons = c.addons ?? {};
        const deps = dependentsOf(name, addons);
        if (deps.length && !cascade)
            throw new Error(`${deps.join(', ')} depend on ${name}: remove them first or use --cascade`);
        const isAddon = Object.hasOwn(addons, name);
        const gone = isAddon ? [name, ...deps] : deps;
        const root = rootOf(name, c, addons);
        for (const n of gone) {
            try {
                const m = readManifest(addonDir(ap, n));
                if (root)
                    forgetInProfiles(c, root, [...Object.keys(m.parts), ...Object.keys(m.options)]);
            }
            catch { }
            delete addons[n];
        }
        if (isAddon) {
            c.addons = addons;
            if (root)
                defaultBuild(ap, root, c.plugins[root], addons);
            writeConfig(ap, c);
            for (const n of gone)
                fs.rmSync(addonDir(ap, n), { recursive: true, force: true });
            const exports = root ? refreshExports(ap, root, c.plugins[root], env) : undefined;
            return { name, removed: true, ...(deps.length ? { addons: deps } : {}), ...(exports ? { exports } : {}) };
        }
        const inst = path.join(ap.installed, name);
        const had = !!c.plugins[name] || fs.existsSync(inst);
        const hs = c.plugins[name]?.exports ?? [];
        if (c.plugins[name] || deps.length) {
            delete c.plugins[name];
            writeConfig(ap, c);
        }
        const exports = hs.map((h) => unexport(ap, name, h, exportedNames(c, h), env));
        fs.rmSync(inst, { recursive: true, force: true });
        for (const n of gone)
            fs.rmSync(addonDir(ap, n), { recursive: true, force: true });
        return { name, removed: had, ...(deps.length ? { addons: deps } : {}), ...(exports.length ? { exports } : {}) };
    });
    gcBuilds(stateDir, GC_GRACE_MS, name); // 지운 플러그인의 빌드는 유예 없이 — 새 세션이 더는 그것을 빌드하지 않는다
    return r;
}
/** export 하거나(--to) 해제한다(--remove). 설정 값은 플러그인 기본 설정 — 프로필 고르기는 미정. 하네스 CLI(claude·codex)를 env 의 PATH 에서 부른다 */
export async function exportPlugin(name, harnesses, remove, stateDir, env = process.env) {
    for (const h of harnesses)
        if (!EXPORT_HARNESSES.includes(h))
            throw new Error(`export target must be ${EXPORT_HARNESSES.join(' or ')}: ${h}`);
    const hs = [...new Set(harnesses)];
    const ap = agentPaths(stateDir);
    const r = await locked(ap, () => {
        const c = readConfig(ap);
        const e = pluginEntry(c, name, 'export');
        const out = [];
        const save = (list) => { if (list.length)
            e.exports = list;
        else
            delete e.exports; writeConfig(ap, c); };
        for (const h of hs) {
            const had = e.exports?.includes(h) ?? false;
            const others = (e.exports ?? []).filter((x) => x !== h);
            if (remove) {
                if (!had) {
                    out.push({ name, harness: h, removed: false, build: null, link: null, excluded: [], notes: ['not exported'] });
                    continue;
                }
                save(others);
                out.push(unexport(ap, name, h, exportedNames(c, h), env));
                continue;
            }
            e.exports = [...others, h];
            out.push(exportTo(ap, name, e, h, exportedNames(c, h), env)); // 실패면 던진다 — 이 하네스는 config 에 적지 않는다
            save(e.exports);
        }
        return out;
    });
    return r;
}
/** 플러그인 항목 — 애드온 이름이면 베이스 이름으로 하라고 알린다. 애드온은 켜고 끄는 단위가 아니다 */
function pluginEntry(c, name, verb) {
    const e = c.plugins[name];
    if (e)
        return e;
    const root = c.addons?.[name] ? rootOf(name, c, c.addons) : null;
    throw new Error(root ? `${name} is an addon of ${root}: slcode plugin ${verb} ${root} ...` : `no agent plugin ${name} (slcode plugin list)`);
}
/** 플러그인 기본 설정에서 part 를 켜고 끄거나 옵션 값을 바꾼다 — `<part>=on|off`, `<옵션>=<값>` 여럿. 하나라도 틀리면 아무것도 바꾸지 않는다 */
export async function setPlugin(name, assignments, stateDir, env = process.env) {
    const ap = agentPaths(stateDir);
    const r = await locked(ap, () => {
        const c = readConfig(ap);
        const e = pluginEntry(c, name, 'set');
        const s = assemble(ap, name, e, c.addons);
        const owner = (key) => (s.owners[key] ? c.addons[s.owners[key]] : e); // 값은 그 part·옵션을 가진 쪽에 둔다 (AddonEntry.values)
        const next = new Map();
        for (const a of assignments) {
            const { kind, key, value } = parseAssignment(s.m, a);
            const o = owner(key);
            if (!next.has(o))
                next.set(o, { parts: { ...o.values.parts }, options: { ...o.values.options } });
            next.get(o)[kind][key] = value;
        }
        for (const [o, v] of next)
            o.values = prune(v, s.m);
        const b = defaultBuild(ap, name, e, c.addons);
        writeConfig(ap, c);
        const exports = refreshExports(ap, name, e, env);
        return { name, values: b.report.values, build: b.id, ...(exports ? { exports } : {}) };
    });
    gcBuilds(stateDir);
    return r;
}
/** builtinRoot 아래 폴더마다 하나 — 이름순. 읽지 못하는 폴더, 애드온, 폴더 이름과 manifest 이름이 다른 것은 뺀다 (ticket slcode-builtin-orchestrate).
 *  해시는 부를 때마다 센다 — 소스 체크아웃에서 고친 내용이 다음 세션에 바로 실린다 */
export function builtinPlugins(builtinRoot) {
    if (!builtinRoot)
        return [];
    let names;
    try {
        names = fs.readdirSync(builtinRoot).sort();
    }
    catch {
        return [];
    }
    const out = [];
    for (const name of names) {
        const dir = path.join(builtinRoot, name);
        try {
            const m = readManifest(dir);
            if (m.name !== name)
                continue;
            out.push({ name, dir, version: m.version, hash: sourceHash(dir, m), source: dir, installedAt: 0, values: {}, builds: {} });
        }
        catch { }
    }
    return out;
}
/** 세션에 실을 후보 — 설치한 이름에 가려지지 않은 내장(이름순) 뒤에 설치한 것(설치 순서). 설치한 쪽이 뒤라 지시문·session.json 에서 내장 값을 덮는다 */
function sessionEntries(c, builtinRoot) {
    return [...builtinPlugins(builtinRoot).filter((b) => !c.plugins[b.name]).map((b) => [b.name, b]), ...Object.entries(c.plugins)];
}
/** 세션에 실을 수 있는 플러그인 이름 (sessionEntries 순서) — builtin 은 내장. 세션 구성 창이 꺼진 것까지 보인다 (ticket slcode-session-config-session-tab) */
export function sessionCandidates(stateDir, builtinRoot) {
    return sessionEntries(readConfig(agentPaths(stateDir)), builtinRoot).map(([name, e]) => ({ name, builtin: !!e.dir }));
}
/** 설치 목록 — 기본 설정 기준의 part·옵션 값과 마지막 빌드 보고 */
export function listPlugins(stateDir, builtinRoot) {
    const ap = agentPaths(stateDir);
    const config = readConfig(ap);
    return sessionEntries(config, builtinRoot).map(([name, e]) => {
        let s = null;
        try {
            s = assemble(ap, name, e, e.dir ? {} : config.addons);
        }
        catch { }
        const m = s?.m ?? null;
        const r = s ? userValues(s.m, [s.values]) : { parts: {}, options: {} };
        const reports = {};
        for (const h of HARNESSES)
            if (e.builds[h]) {
                try {
                    reports[h] = JSON.parse(fs.readFileSync(path.join(ap.build, e.builds[h], BUILD_FILES.report), 'utf8'));
                }
                catch {
                    reports[h] = null;
                }
            }
        const exported = {};
        for (const h of e.exports ?? []) {
            try {
                const x = JSON.parse(fs.readFileSync(path.join(ap.build, e.builds[h], 'export', h, BUILD_FILES.report), 'utf8'));
                exported[h] = s ? withPartConditions(x, s.m, s.values) : x;
            }
            catch {
                exported[h] = null;
            }
        }
        return {
            name, version: e.version, ...(s ? compat(e.dir ?? path.join(ap.installed, name), s.m) : { grade: null, lost: { claude: [], codex: [] } }), source: e.source, installedAt: e.installedAt, ...(e.dir ? { builtin: true } : {}),
            parts: m ? Object.entries(m.parts).map(([k, p]) => ({ name: k, on: r.parts[k], required: p.required, default: p.default, when: p.when ? whenText(p.when) : null, needs: Object.keys(p.when?.part ?? {}), addon: s?.owners[k] ?? null })) : [],
            options: m ? Object.entries(m.options).map(([k, o]) => ({ name: k, type: o.type, value: r.options[k], default: o.default, label: o.label ?? null })) : [],
            reports, addons: s?.addons ?? [], exports: e.exports ?? [], exported, ...sourceState(e),
        };
    });
}
/** 원본 폴더가 있는가, 그 내용이 설치한 것과 다른가 — 부를 때마다 센다. 내장은 고칠 수 없다(복사해서 고친다) */
function sourceState(e) {
    if (e.dir || !path.isAbsolute(e.source) || !fs.statSync(e.source, { throwIfNoEntry: false })?.isDirectory())
        return { editable: false, edited: false };
    try {
        return { editable: true, edited: sourceHash(e.source, readManifest(e.source)) !== e.hash };
    }
    catch {
        return { editable: true, edited: true };
    } // 원본 manifest 가 깨졌다 — 설치본과 다르다
}
/** 베이스가 없어 어디에도 실리지 않는 애드온 — 옛 사본이 베이스를 지웠을 때 남는다. 베이스를 다시 add 하면 돌아온다 */
export function orphanAddons(stateDir) {
    const c = readConfig(agentPaths(stateDir));
    return Object.entries(c.addons ?? {}).filter(([n]) => !rootOf(n, c, c.addons)).map(([name, a]) => ({ name, version: a.version, base: a.base }));
}
/** 합친 manifest — slcode 프로필이 애드온의 part·옵션 값을 받을 때 쓴다 */
export function pluginManifest(ap, c, name, builtinRoot) {
    const e = sessionEntries(c, builtinRoot).find(([n]) => n === name)?.[1];
    if (!e)
        throw new Error(`no agent plugin ${name}`);
    return assemble(ap, name, e, e.dir ? {} : c.addons).m;
}
/** 빌드한 js/ts 훅의 보고 줄 — 빼거나 고칠 것과 하네스별 tsc 검사 경고 (ticket slcode-agent-plugin-script-portable). build 는 Claude 빌드(스크립트는 거기서 묶는다).
 *  CLI 의 add·set 이 stderr 에, 웹 관리 화면이 플러그인 칸에 보인다. 경고일 뿐 빌드는 그대로 */
export async function scriptWarnings(name, build, stateDir) {
    const ap = agentPaths(stateDir);
    let rep;
    try {
        rep = JSON.parse(fs.readFileSync(path.join(ap.build, build, BUILD_FILES.report), 'utf8'));
    }
    catch {
        return [];
    }
    const sc = rep.scripts ?? { built: [], failed: [], warnings: [] }, cm = rep.commands ?? { built: [], failed: [], warnings: [] };
    if (!(sc.built.length + sc.failed.length + cm.built.length + cm.failed.length))
        return [];
    const lines = [...sc.failed, ...cm.failed].map((x) => `  failed: ${x}`).concat([...sc.warnings, ...cm.warnings].map((x) => `  warning: ${x}`));
    const inst = path.join(ap.installed, name);
    const config = readConfig(ap);
    const m = config.plugins[name] ? assemble(ap, name, config.plugins[name], config.addons).m : null;
    const file = (s) => path.join(m ? partRoot(inst, m, s.split('/')[0]) : inst, s); // "<part>/<경로>" — 애드온 part 는 애드온 폴더에 있다
    const c = await checkScripts(sc.built.map(file), ['claude', 'codex'], stateDir ?? defaultStateDir(), inst);
    // 명령은 slcode 의 Claude 세션에서만 돈다 — claude 표로만 본다
    const k = await checkScripts(cm.built.map(file), ['claude'], stateDir ?? defaultStateDir(), inst);
    const skipped = c.skipped ?? k.skipped;
    if (skipped)
        lines.push(`  type check skipped: ${skipped}`);
    for (const r of [c, k])
        for (const [h, ws] of Object.entries(r.warnings))
            lines.push(...ws.map((w) => `  ${h === 'codex' ? 'codex export' : h}: ${w}`));
    return lines;
}
/** 그 플러그인을 이 세션에 싣는가 — 세션의 on, 없으면 프로필(없으면 모두) */
export const sessionLoads = (session, profile, name) => session[name]?.on ?? (!profile || loadsPlugin(profile, name));
/** Claude 가 플러그인 데이터 폴더로 쓰는 곳 — <설정 폴더>/plugins/data/<이름>-inline (SDK 로 실은 플러그인의 출처는 inline) */
export function claudeDataDir(name, env) {
    const config = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
    return path.join(config, 'plugins', 'data', `${name}-inline`.replace(/[^A-Za-z0-9_-]/g, '-'));
}
/** 플러그인 하나의 지금 빌드 — 기본 설정 < 프로필 < 세션 값. Claude 는 지시문의 경로 변수를 세션 링크 경로로 바꾼다 (Claude 는 지시문을 치환하지 않는다).
 *  Codex 빌드는 이미 바꿨다 — 데이터 폴더만 만든다 */
function plan(ap, name, e, link, layers, env, harness = 'claude', params = {}) {
    const inst = e.dir ?? path.join(ap.installed, name);
    const s = assemble(ap, name, e, e.dir ? {} : undefined);
    const m = s.m;
    const b = ensureBuild(ap.build, inst, m, resolveValues(m, [s.values, ...layers], params, env), s.hash, harness);
    const leftOut = leftOutNotes(name, s);
    const read = (f) => { try {
        return fs.readFileSync(path.join(b.dir, f), 'utf8');
    }
    catch {
        return null;
    } };
    const base = { name, version: m.version, build: b.id, values: b.report.values, env: m.env };
    if (harness === 'codex') {
        const root = path.join(b.dir, 'codex');
        fs.mkdirSync(path.join(ap.data, name), { recursive: true, mode: 0o700 });
        const has = (d) => (fs.existsSync(path.join(root, d)) ? path.join(root, d) : null);
        const bin = has('bin');
        const h = createHash('sha256');
        const ext = b.report.external?.placed ?? {}; // 외부 파일은 캐시 식별자로 — 큰 파일을 세션마다 읽지 않게
        if (bin)
            for (const r of walk(bin))
                h.update(`${r}\0`).update(ext[`bin/${r}`] ?? fs.readFileSync(path.join(bin, r))).update('\0');
        return { ...base, instructions: read(BUILD_FILES.instructions) ?? '', settings: null, target: root, leftOut, codex: { root, skills: has('skills'), bin, binSum: h.digest('hex'), args: JSON.parse(read(BUILD_FILES.codexArgs) ?? '[]') } };
    }
    const instructions = (read(BUILD_FILES.instructions) ?? '').replaceAll('${CLAUDE_PLUGIN_ROOT}', link).replaceAll('${CLAUDE_PLUGIN_DATA}', claudeDataDir(name, env));
    const st = read(BUILD_FILES.settings);
    return { ...base, instructions, settings: st ? JSON.parse(st) : null, target: path.join(b.dir, 'claude', name), leftOut };
}
/** 링크를 새 대상으로 — 옆에 만든 뒤 rename 으로 바꾼다 (Windows 는 junction) */
function relink(link, target) {
    const tmp = `${link}.tmp-${randomUUID().slice(0, 8)}`;
    fs.symlinkSync(target, tmp, 'junction');
    fs.renameSync(tmp, link);
}
/** 세션을 띄울 때 — 설치한 플러그인마다 그 하네스의 빌드를 만들고(있으면 다시 쓰고) 세션 폴더에 링크를 건다. 싣지 못한 것은 notes 에.
 *  Codex 는 링크로 빌드를 정리에서 지킬 뿐, 넘기는 경로는 빌드 폴더 그대로다 (빌드 안의 경로 변수를 이미 그 경로로 바꿨다).
 *  세션의 on 이 있으면 그것, 없으면 프로필이 싣는 플러그인만(sessionLoads), 설정 값은 기본 설정 < 프로필 < 세션 (ticket slcode-session-profile). params 는 세션 인자 — 켠 part 의 조건 when 이 본다. env 도 그대로 조건이 보고, manifest env 는 보지 않는다(part 가 자기 조건을 스스로 켤 수 있다, ticket slcode-agent-plugin-part-when-part) */
export function loadSessionPlugins(sessionDir, env, session = {}, stateDir, harness = 'claude', profile, params = {}, builtinRoot) {
    const ap = agentPaths(stateDir);
    const links = path.join(sessionDir, SESSION_LINKS);
    fs.rmSync(links, { recursive: true, force: true }); // 지난 기동의 링크 — 지운 플러그인이 남지 않게
    const out = { plugins: [], append: '', settings: null, env: {}, loaded: [], notes: [], codex: { roots: [], bin: [], args: [] } };
    const config = readConfig(ap);
    try {
        refreshLauncher(ap, config);
    }
    catch { } // 훅 명령의 런처 — 세션을 막지 않는다
    const entries = sessionEntries(config, builtinRoot).filter(([name]) => sessionLoads(session, profile, name));
    if (!entries.length)
        return out;
    fs.mkdirSync(links, { recursive: true, mode: 0o700 });
    const texts = [];
    for (const [name, e] of entries) {
        const link = path.join(links, name);
        try {
            const { target, leftOut, ...p } = plan(ap, name, e, link, [profile && profileValues(profile, name), session[name]], env, harness, params);
            out.notes.push(...leftOut);
            relink(link, target);
            if (p.codex) {
                if (p.codex.skills)
                    out.codex.roots.push(p.codex.skills);
                if (p.codex.bin)
                    out.codex.bin.push(p.codex.bin);
                out.codex.args.push(...p.codex.args);
            }
            else
                out.plugins.push({ type: 'local', path: link });
            out.loaded.push(p);
            if (p.instructions.trim())
                texts.push(p.instructions.trim());
            Object.assign(out.env, p.env);
            if (p.settings)
                out.settings = { ...out.settings, ...p.settings };
        }
        catch (err) {
            out.notes.push(`${name}: ${err.message}`);
        }
    }
    out.append = texts.join('\n\n');
    return out;
}
export function reloadSessionPlugins(sessionDir, loaded, env, session = {}, stateDir, harness = 'claude', profile, params = {}, builtinRoot) {
    const ap = agentPaths(stateDir);
    const plugins = Object.fromEntries(sessionEntries(readConfig(ap), builtinRoot));
    const links = path.join(sessionDir, SESSION_LINKS);
    const later = [], removed = [], next = [], roots = [], notes = [];
    // Codex 빌드의 값엔 빌드 폴더 경로가 박혀 있다 — 견줄 때는 다시 변수로
    const norm = (t, l) => (l.codex ? t.replaceAll(l.codex.root, '${CLAUDE_PLUGIN_ROOT}') : t);
    for (const old of loaded) {
        const link = path.join(links, old.name);
        const e = plugins[old.name];
        if (!e || !sessionLoads(session, profile, old.name)) {
            fs.rmSync(link, { force: true });
            fs.rmSync(`${link}@skills`, { force: true });
            removed.push(old.name);
            continue;
        }
        const { target, leftOut, ...p } = plan(ap, old.name, e, link, [profile && profileValues(profile, old.name), session[old.name]], env, harness, params);
        notes.push(...leftOut);
        if (p.codex) {
            let start = '';
            try {
                start = fs.readlinkSync(link);
            }
            catch { }
            if (path.resolve(path.dirname(link), start) === target)
                fs.rmSync(`${link}@skills`, { force: true });
            else
                relink(`${link}@skills`, target);
        }
        else
            relink(link, target);
        const what = [];
        if (norm(p.instructions, p) !== norm(old.instructions, old))
            what.push('instructions');
        if (JSON.stringify(p.env) !== JSON.stringify(old.env))
            what.push('env');
        if (JSON.stringify(p.settings) !== JSON.stringify(old.settings))
            what.push('session.json');
        if (p.codex && old.codex) {
            if (norm(JSON.stringify(p.codex.args), p) !== norm(JSON.stringify(old.codex.args), old))
                what.push('mcp');
            if (p.codex.binSum !== old.codex.binSum)
                what.push('bin');
        }
        if (p.codex?.skills)
            roots.push(p.codex.skills);
        if (what.length)
            later.push({ name: old.name, what });
        next.push({ ...p, instructions: old.instructions, env: old.env, settings: old.settings, ...(old.codex ? { codex: { ...old.codex, skills: p.codex?.skills ?? null } } : {}) });
    }
    for (const name of Object.keys(plugins))
        if (!loaded.some((l) => l.name === name) && sessionLoads(session, profile, name))
            later.push({ name, what: ['installed'] });
    return { loaded: next, later, removed, roots, notes };
}
/** 지금 설정으로 빌드하면 나올 식별자 — 세션이 실은 것과 다르면 다시 실을 것이 있다. 빌드하지 않는다 */
export function currentBuilds(session = {}, stateDir, harness = 'claude', profile, params = {}, env = {}, builtinRoot) {
    const ap = agentPaths(stateDir);
    const out = {};
    for (const [name, e] of sessionEntries(readConfig(ap), builtinRoot)) {
        if (!sessionLoads(session, profile, name))
            continue;
        try {
            const s = assemble(ap, name, e, e.dir ? {} : undefined);
            out[name] = buildId(valuesString(resolveValues(s.m, [s.values, profile && profileValues(profile, name), session[name]], params, env)), s.hash, harness);
        }
        catch {
            out[name] = null;
        }
    }
    return out;
}
/** 세션이 닫힐 때 — 링크를 떼어 그 빌드를 정리 대상으로 */
export function unlinkSessionPlugins(sessionDir) { fs.rmSync(path.join(sessionDir, SESSION_LINKS), { recursive: true, force: true }); }
/** 아무도 가리키지 않는 오래된 빌드를 지운다 — config 의 마지막 빌드, 세션 폴더의 링크, export/ 아래 링크가 가리키는 것은 남긴다.
 *  removed 는 방금 지운 플러그인 이름 — 그 플러그인의 빌드는 유예 없이 지운다 */
export function gcBuilds(stateDir, graceMs = GC_GRACE_MS, removed) {
    const ap = agentPaths(stateDir);
    let ids;
    try {
        ids = fs.readdirSync(ap.build);
    }
    catch {
        return [];
    }
    const keep = new Set();
    for (const e of Object.values(readConfig(ap).plugins))
        for (const id of Object.values(e.builds))
            if (id)
                keep.add(id);
    const mark = (link) => {
        try {
            const rel = path.relative(ap.build, path.resolve(path.dirname(link), fs.readlinkSync(link)));
            if (!rel.startsWith('..'))
                keep.add(rel.split(path.sep)[0]);
        }
        catch { }
    };
    const sub = (d) => { try {
        return fs.readdirSync(d);
    }
    catch {
        return [];
    } };
    for (const slug of sub(ap.sessionsDir))
        for (const id of sub(path.join(ap.sessionsDir, slug))) {
            const d = path.join(ap.sessionsDir, slug, id, SESSION_LINKS);
            for (const n of sub(d))
                mark(path.join(d, n));
        }
    const walkLinks = (d) => { for (const n of sub(d)) {
        const p = path.join(d, n);
        try {
            if (fs.lstatSync(p).isSymbolicLink())
                mark(p);
            else if (fs.statSync(p).isDirectory())
                walkLinks(p);
        }
        catch { }
    } };
    walkLinks(ap.export);
    const gone = [];
    const now = Date.now();
    for (const id of ids) {
        if (keep.has(id))
            continue;
        const d = path.join(ap.build, id);
        let ofRemoved = false;
        if (removed)
            try {
                ofRemoved = JSON.parse(fs.readFileSync(path.join(d, BUILD_FILES.report), 'utf8')).name === removed;
            }
            catch { }
        try {
            if (!ofRemoved && now - fs.statSync(d).mtimeMs < graceMs)
                continue;
        }
        catch {
            continue;
        }
        fs.rmSync(d, { recursive: true, force: true });
        gone.push(id);
    }
    gcFiles(ap.files, usedFiles(ap), graceMs);
    return gone;
}
/** 설치한 플러그인·애드온의 manifest 가 가리키는 외부 파일(모든 플랫폼) — 지운 빌드가 쓰던 것은 세션의 빌드가 하드링크로 갖고 있다 */
function usedFiles(ap) {
    const c = readConfig(ap);
    const dirs = [...Object.keys(c.plugins).map((n) => path.join(ap.installed, n)), ...Object.keys(c.addons ?? {}).map((n) => addonDir(ap, n))];
    const keep = new Set();
    for (const d of dirs)
        try {
            for (const p of Object.values(readManifest(d).parts))
                for (const f of p.files ?? [])
                    keep.add(f.sha256);
        }
        catch { }
    return keep;
}
