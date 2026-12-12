// 에이전트 플러그인 만들기·고치기 (ticket plugin-editor, 사용자 결정 2026-12-11·12) — 편집과 설치를 나눈다.
// 여기 함수는 원본 폴더의 파일만 쓰고 설치본·빌드·세션은 건드리지 않는다. 만들기(newPlugin)·복사(copyPlugin)만 마지막에 설치까지 한다.
// 반영은 사용자가 업데이트를 누를 때 한 번이고, 플러그인 창은 그때 --strict 로 검사한다.
// 파일 위치는 plugin inspect 의 항목 file 과 같은 "<part>/<경로>"(manifest 는 그 파일 이름)이고, 한 파일에 여럿이 든 항목은 inspect 의 at(JSON 안의 위치)으로 다룬다.
import fs from 'node:fs';
import path from 'node:path';
import { MANIFEST, parseManifest, readManifest, sourceFiles } from './agentFormat.js';
import { addPlugin, agentPaths, builtinPlugins, readConfig } from './agentPlugins.js';
import { COMMAND_NAME, HOOK_EVENTS } from './hookApi.js';
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => { try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
}
catch {
    return undefined;
} };
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`); };
const isEmptyDir = (d) => { const st = fs.statSync(d, { throwIfNoEntry: false }); return !st || (st.isDirectory() && !fs.readdirSync(d).length); };
/** 새 항목의 빈 틀 — 검사에 오류가 나지 않는 꼴이되, 채워야 할 칸(설명·MCP 명령)은 비워 경고·오류로 드러나게 한다 */
const TEMPLATES = {
    skill: (n) => `---\nname: ${n}\ndescription: \n---\n\n# ${n}\n\n`,
    instruction: () => '',
    hook: () => `import { slcode } from 'slcode/api';\n\nslcode.on('PreToolUse', { matcher: 'Bash' }, (hook) => {\n});\n\nslcode.run();\n`,
    command: (n) => `import { slcode } from 'slcode/api';\n\nslcode.command({\n  description: '${n}',\n  run: (cmd) => {\n  },\n});\n`, // 명령은 빈 설명이 오류라 이름을 넣어 둔다
    flow: () => `description: \nstart: work\nnodes:\n  work:\n    agent: main\n    guide: \n    next:\n      done: end\n  end:\n    end: true\n`,
    agent: (n) => `---\nname: ${n}\ndescription: \n---\n\n`,
};
/** 고칠 원본 폴더 — 설치한 플러그인의 출처가 지금 있는 폴더일 때만 */
export function editRoot(name, stateDir) {
    const c = readConfig(agentPaths(stateDir));
    const e = c.plugins[name];
    if (!e)
        throw new Error(c.addons?.[name] ? `${name} is an addon; edit it from its own folder` : `no installed agent plugin ${name}`);
    if (!path.isAbsolute(e.source))
        throw new Error(`${name} was installed from ${e.source}, not a folder (copy it to a folder to edit)`);
    if (!fs.statSync(e.source, { throwIfNoEntry: false })?.isDirectory())
        throw new Error(`the folder of ${name} is gone: ${e.source} (copy it to a folder to edit)`);
    return e.source;
}
/** slcode plugin new <폴더> — 빈 템플릿(manifest 와 빈 main/)을 만들고 설치까지 */
export async function newPlugin(dir, stateDir, env = process.env) {
    const abs = path.resolve(dir);
    const name = path.basename(abs);
    const text = `${JSON.stringify({ name, version: '0.1.0', parts: { main: {} } }, null, 2)}\n`;
    parseManifest(text); // 폴더 이름이 플러그인 이름 규칙에 맞는가
    if (!isEmptyDir(abs))
        throw new Error(`${abs} is not an empty folder`);
    if (readConfig(agentPaths(stateDir)).plugins[name])
        throw new Error(`${name} is already installed (slcode plugin list)`);
    fs.mkdirSync(path.join(abs, 'main'), { recursive: true });
    fs.writeFileSync(path.join(abs, MANIFEST), text);
    return addPlugin(abs, stateDir, env);
}
/** 복사해서 고치기 — 설치본이나 내장 원본을 dir 에 복사하고 그 폴더로 설치한다. 출처가 그 폴더로 바뀐다 */
export async function copyPlugin(name, dir, stateDir, env = process.env, builtinRoot, install = (d) => addPlugin(d, stateDir, env)) {
    const ap = agentPaths(stateDir);
    const from = readConfig(ap).plugins[name] ? path.join(ap.installed, name) : builtinPlugins(builtinRoot).find((b) => b.name === name)?.dir;
    if (!from)
        throw new Error(`no agent plugin ${name}`);
    const abs = path.resolve(dir);
    if (!isEmptyDir(abs))
        throw new Error(`${abs} is not an empty folder`);
    const m = readManifest(from);
    for (const rel of sourceFiles(from, m)) {
        const to = path.join(abs, rel);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(path.join(from, rel), to);
        fs.chmodSync(to, fs.statSync(path.join(from, rel)).mode & 0o777);
    }
    for (const p of Object.keys(m.parts))
        fs.mkdirSync(path.join(abs, p), { recursive: true });
    return install(abs);
}
/** "<part>/<경로>" 또는 manifest 이름을 root 안의 절대 경로로 */
function within(root, m, file) {
    if (file === MANIFEST)
        return path.join(root, MANIFEST);
    const rel = file.replace(/\\/g, '/');
    const segs = rel.split('/');
    if (path.isAbsolute(file) || segs.some((s) => s === '..' || s === '') || segs.length < 2 || !(segs[0] in m.parts))
        throw new Error(`not a file of a part: ${file}`);
    return path.join(root, ...segs);
}
/** JSON 안의 위치를 찾아 값을 바꾸거나(value) 뺀다(value 없음, 배열이면 그 자리를 당긴다) */
function atPath(doc, at, value) {
    if (!at.length)
        throw new Error('empty JSON position');
    let cur = doc;
    for (const k of at.slice(0, -1)) {
        cur = cur?.[k];
        if (cur === undefined || typeof cur !== 'object')
            throw new Error(`no entry at ${at.join('.')}`);
    }
    const last = at[at.length - 1];
    if (!(cur && typeof cur === 'object' && last in cur))
        throw new Error(`no entry at ${at.join('.')}`);
    if (value !== undefined)
        cur[last] = value;
    else if (Array.isArray(cur))
        cur.splice(Number(last), 1);
    else
        delete cur[last];
}
const opened = (name, stateDir) => { const root = editRoot(name, stateDir); return { root, m: readManifest(root) }; };
/** 파일 하나를 쓴다. at 이 있으면 그 JSON 파일의 그 위치만 text(JSON)로 바꾼다 */
export function saveItem(name, file, text, at, stateDir) {
    const { root, m } = opened(name, stateDir);
    const f = within(root, m, file);
    if (at?.length) {
        let v;
        try {
            v = JSON.parse(text);
        }
        catch (e) {
            throw new Error(`not JSON: ${e.message}`);
        }
        const doc = readJson(f);
        if (doc === undefined)
            throw new Error(`${file} is not JSON`);
        atPath(doc, at, v);
        writeJson(f, doc);
        return;
    }
    if (file === MANIFEST)
        parseManifest(text); // 깨진 manifest 는 쓰지 않는다 — 플러그인 전체를 읽을 수 없게 된다
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
}
/** 새 항목을 빈 틀로 만든다 */
export function addItem(name, part, kind, item, stateDir) {
    const { root, m } = opened(name, stateDir);
    if (!(part in m.parts))
        throw new Error(`no part ${part}`);
    const dir = path.join(root, part);
    const file = (rel) => `${part}/${rel}`;
    /** skill·명령·flow 는 폴더가 항목이라 폴더가 있으면 겹친다 */
    const fresh = (rel, text) => {
        const f = path.join(dir, rel);
        const holder = /^(skills|commands|flows)\//.test(rel) ? path.dirname(f) : f;
        if (fs.existsSync(holder))
            throw new Error(`${file(path.relative(dir, holder).split(path.sep).join('/'))} already exists`);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, text);
        return text;
    };
    if (kind === 'hookCommand') {
        if (!HOOK_EVENTS.includes(item))
            throw new Error(`event must be one of ${HOOK_EVENTS.join(', ')}`);
        const f = path.join(dir, 'hooks/hooks.json');
        const doc = fs.existsSync(f) ? readJson(f) : { hooks: [] };
        if (!isObj(doc) || !Array.isArray(doc.hooks))
            throw new Error(`${file('hooks/hooks.json')} is not a { "hooks": [...] } file`);
        const entry = { type: 'command', event: item, command: '', compat: 'claude' };
        doc.hooks.push(entry);
        writeJson(f, doc);
        return { kind: 'hook', name: item, file: file('hooks/hooks.json'), text: JSON.stringify(entry, null, 2), at: ['hooks', doc.hooks.length - 1] };
    }
    if (!COMMAND_NAME.test(item))
        throw new Error(`name must match ${COMMAND_NAME}`);
    switch (kind) {
        case 'skill': return { kind, name: item, file: file(`skills/${item}/SKILL.md`), text: fresh(`skills/${item}/SKILL.md`, TEMPLATES.skill(item)) };
        case 'instruction': return { kind, name: item, file: file(`instructions/${item}.md`), text: fresh(`instructions/${item}.md`, TEMPLATES.instruction()) };
        case 'command': return { kind, name: `/${item}`, file: file(`commands/${item}/COMMAND.ts`), text: fresh(`commands/${item}/COMMAND.ts`, TEMPLATES.command(item)) };
        case 'flow': return { kind, name: item, file: file(`flows/${item}/FLOW.yaml`), text: fresh(`flows/${item}/FLOW.yaml`, TEMPLATES.flow()) };
        case 'agent': return { kind, name: item, file: file(`raw/claude/agents/${item}.md`), text: fresh(`raw/claude/agents/${item}.md`, TEMPLATES.agent(item)) };
        case 'hook': {
            const rel = `hooks/${item}.ts`;
            const f = path.join(dir, 'hooks/hooks.json');
            const doc = fs.existsSync(f) ? readJson(f) : { hooks: [] };
            if (!isObj(doc) || !Array.isArray(doc.hooks))
                throw new Error(`${file('hooks/hooks.json')} is not a { "hooks": [...] } file`);
            const text = fresh(rel, TEMPLATES.hook());
            doc.hooks.push({ type: 'script', file: rel });
            writeJson(f, doc);
            return { kind, name: rel, file: file(rel), text };
        }
        case 'mcp': {
            const f = path.join(dir, '.mcp.json');
            const doc = fs.existsSync(f) ? readJson(f) : { mcpServers: {} };
            if (!isObj(doc))
                throw new Error(`${file('.mcp.json')} is not JSON`);
            const servers = isObj(doc.mcpServers) ? doc.mcpServers : doc;
            if (item in servers)
                throw new Error(`MCP server ${item} already exists`);
            const def = { command: '', args: [] };
            servers[item] = def;
            writeJson(f, doc);
            return { kind, name: item, file: file('.mcp.json'), text: JSON.stringify(def, null, 2), at: servers === doc ? [item] : ['mcpServers', item] };
        }
    }
    throw new Error(`unknown kind ${kind}`);
}
/** 항목을 지운다 — at 이면 그 JSON 위치만, skill·명령·flow 는 폴더째, 훅 스크립트는 파일과 그것을 가리키는 hooks.json 항목 */
export function removeItem(name, file, at, stateDir) {
    const { root, m } = opened(name, stateDir);
    const f = within(root, m, file);
    if (file === MANIFEST)
        throw new Error(`${MANIFEST} cannot be removed`);
    if (at?.length) {
        const doc = readJson(f);
        if (doc === undefined)
            throw new Error(`${file} is not JSON`);
        atPath(doc, at);
        writeJson(f, doc);
        return;
    }
    const [part, ...rest] = file.split('/');
    const rel = rest.join('/');
    const folder = /^(?:raw\/claude\/)?skills\/[^/]+\/SKILL\.md$|^commands\/[^/]+\/COMMAND\.(?:ts|js)$|^flows\/[^/]+\/FLOW\.ya?ml$/.test(rel);
    if (folder) {
        fs.rmSync(path.dirname(f), { recursive: true, force: true });
        return;
    }
    const hooks = path.join(root, part, 'hooks/hooks.json');
    const doc = readJson(hooks);
    if (isObj(doc) && Array.isArray(doc.hooks)) {
        const keep = doc.hooks.filter((e) => !(isObj(e) && e.type === 'script' && typeof e.file === 'string' && path.posix.normalize(e.file) === rel));
        if (keep.length !== doc.hooks.length) {
            doc.hooks = keep;
            writeJson(hooks, doc);
        }
    }
    fs.rmSync(f, { force: true });
}
/** manifest 원문 — 화면이 판·required·when·env 같은 칸을 글로 고칠 때 읽는다(쓰기는 saveItem) */
export function manifestText(name, stateDir) {
    return fs.readFileSync(path.join(editRoot(name, stateDir), MANIFEST), 'utf8');
}
/** part·옵션 고치기 — 결과 manifest 를 parseManifest 로 확인한 뒤에만 쓴다 */
export function editManifest(name, op, stateDir) {
    const { root } = opened(name, stateDir);
    const f = path.join(root, MANIFEST);
    const doc = readJson(f);
    if (!isObj(doc))
        throw new Error(`${MANIFEST} is not JSON`);
    let after = null;
    if ('addPart' in op) {
        if (isObj(doc.parts) && op.addPart in doc.parts)
            throw new Error(`part ${op.addPart} already exists`);
        doc.parts = { ...(isObj(doc.parts) ? doc.parts : {}), [op.addPart]: {} };
        after = () => fs.mkdirSync(path.join(root, op.addPart), { recursive: true });
    }
    else if ('removePart' in op) {
        if (!isObj(doc.parts) || !(op.removePart in doc.parts))
            throw new Error(`no part ${op.removePart}`);
        delete doc.parts[op.removePart];
        after = () => fs.rmSync(path.join(root, op.removePart), { recursive: true, force: true });
    }
    else if ('addOption' in op) {
        const o = op.addOption;
        if (isObj(doc.options) && o.name in doc.options)
            throw new Error(`option ${o.name} already exists`);
        doc.options = { ...(isObj(doc.options) ? doc.options : {}), [o.name]: { type: o.type, ...(o.default !== undefined ? { default: o.default } : {}), ...(o.label ? { label: o.label } : {}) } };
    }
    else if ('removeOption' in op) {
        if (!isObj(doc.options) || !(op.removeOption in doc.options))
            throw new Error(`no option ${op.removeOption}`);
        delete doc.options[op.removeOption];
    }
    else
        throw new Error('manifest change must be addPart, removePart, addOption or removeOption');
    const text = `${JSON.stringify(doc, null, 2)}\n`;
    parseManifest(text);
    fs.writeFileSync(f, text);
    after?.();
}
