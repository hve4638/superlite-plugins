// 에이전트 플러그인 분석 (ticket plugin-inspect, 사용자 결정 2026-12-05) — `slcode plugin inspect <이름|폴더> [--json]`.
// part 별로 든 것(skill·지시문·훅·명령·MCP·flow·서브에이전트·bin·raw·그 밖의 파일)과 내용, 오류·경고, 하네스별 빠지는 것을 한 번에 돌려준다.
// 검사는 임시 폴더에 모든 part 를 켠 Claude 빌드를 실제로 만들어 그 보고를 모은다 — 빌드가 빼는 것과 같은 판단이다. 끝나면 임시 폴더는 지운다.
// 오류는 add 가 거부하거나 빌드가 빼는 것, 경고는 실리지만 고칠 것이다. 하네스별 빠지는 것(lost)은 plugin list 와 같은 규칙이고 problems 에 섞지 않는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADDON_MANIFEST, aliasErrors, commandErrors, compat, frontmatter, MANIFEST, mcpTransport, partRoot, readManifest, walk, whenText } from './agentFormat.js';
import { buildClaude, BUILD_FILES } from './agentBuild.js';
import { readCommands, readScripts } from './agentHooks.js';
import { agentPaths, builtinPlugins, readConfig } from './agentPlugins.js';
import { addonDir, assemble } from './agentAddons.js';
import { checkScripts } from './scriptCheck.js';
import { defaultStateDir } from './paths.js';
import { cachedLinks, forHere, platformOf } from './externalFiles.js';
const TEXT_MAX = 64 * 1024;
const TEXT_BUDGET = 4 * 1024 * 1024;
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => { try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
}
catch {
    return undefined;
} };
/** / 나 \ 가 들어가거나 . 으로 시작하면 폴더 — 플러그인 이름은 . 으로 시작할 수 없고 / 를 담지 못한다 */
export const isFolderArg = (arg) => /[\\/]/.test(arg) || arg.startsWith('.');
export async function inspectPlugin(target, stateDir = defaultStateDir(), opts = {}) {
    if (isFolderArg(target)) {
        const dir = path.resolve(target);
        if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())
            throw new Error(`no folder ${dir}`);
        return inspectDir(dir, () => ({ m: readManifest(dir), addons: [] }), { from: 'folder', source: null }, stateDir, opts);
    }
    const ap = agentPaths(stateDir);
    const c = readConfig(ap);
    const e = c.plugins[target];
    if (e)
        return inspectDir(path.join(ap.installed, target), () => assemble(ap, target, e, c.addons), { from: 'installed', source: e.source }, stateDir, opts);
    const b = builtinPlugins(opts.builtinRoot).find((x) => x.name === target);
    if (b)
        return inspectDir(b.dir, () => ({ m: readManifest(b.dir), addons: [] }), { from: 'builtin', source: null }, stateDir, opts);
    const a = c.addons?.[target];
    if (a) {
        const dir = addonDir(ap, target);
        return inspectDir(dir, () => ({ m: readManifest(dir), addons: [] }), { from: 'addon', source: a.source }, stateDir, opts);
    }
    throw new Error(`no agent plugin ${target} (slcode plugin list; a folder is given as a path, e.g. ./${target})`);
}
const manifestFile = (dir) => [MANIFEST, ADDON_MANIFEST].find((f) => fs.existsSync(path.join(dir, f))) ?? null;
async function inspectDir(root, load, meta, stateDir, opts) {
    const empty = { name: path.basename(root), version: null, ...meta, root, addon: null, grade: null, parts: [], options: [], env: {}, addons: [], problems: [], lost: { claude: [], codex: [] } };
    let loaded;
    try {
        loaded = load();
    }
    catch (e) {
        return { ...empty, problems: [{ level: 'error', file: manifestFile(root), message: e.message }] };
    }
    const { m, addons, owners = {} } = loaded;
    const problems = [];
    const roots = [...new Set([root, ...Object.values(m.roots ?? {})])];
    for (const dir of roots)
        problems.push(...manifestWarnings(dir, dir === root ? '' : `addon ${path.basename(dir)}: `));
    const partNames = Object.keys(m.parts);
    for (const p of partNames)
        if (!fs.statSync(path.join(partRoot(root, m, p), p), { throwIfNoEntry: false })?.isDirectory())
            problems.push({ level: 'warning', file: null, message: `part folder ${p} does not exist` });
    if (meta.from === 'folder')
        for (const n of fs.readdirSync(root).sort()) {
            if (n.startsWith('.') || n === 'node_modules' || Object.hasOwn(m.parts, n) || !fs.statSync(path.join(root, n)).isDirectory())
                continue;
            problems.push({ level: 'warning', file: null, message: `folder ${n} is not a part in ${manifestFile(root)}: add does not copy it` });
        }
    problems.push(...[...aliasErrors(root, m), ...commandErrors(root, m)].map((l) => splitLine('error', l)));
    const ap = agentPaths(stateDir);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slcode-inspect-'));
    const parts = [];
    try {
        // 모든 part 를 켠다 — when 은 세션마다 보는 것이라 여기서는 무시하고, 옵션은 기본값
        const all = { parts: Object.fromEntries(partNames.map((p) => [p, true])), options: Object.fromEntries(Object.entries(m.options).map(([k, o]) => [k, o.default])) };
        const report = buildClaude(root, m, all, 'inspect', tmp, path.join(ap.dir, 'tools'), path.join(ap.dir, 'files'));
        problems.push(...reportProblems(report, (p) => partRoot(root, m, p)));
        const scripts = readScripts(path.join(tmp, BUILD_FILES.scripts)), commands = readCommands(path.join(tmp, BUILD_FILES.commands));
        problems.push(...await typeWarnings(root, m, scripts, commands, stateDir));
        const plugin = path.join(tmp, 'claude', m.name);
        const text = texter();
        for (const p of partNames) {
            const proot = partRoot(root, m, p);
            problems.push(...rootRefs(proot, p, plugin));
            const r = partItems(proot, p, scripts, commands, text, opts.checkFlow);
            problems.push(...r.problems);
            const spec = m.parts[p];
            const files = (spec.files ?? []).map((f) => ({ url: f.url, sha256: f.sha256, platform: platformOf(f), to: f.to, state: !forHere(f) ? 'other platform' : cachedLinks(ap.files, [f]).missing.length ? 'missing' : 'ready' }));
            parts.push({ name: p, required: spec.required, default: spec.default, when: spec.when ? whenText(spec.when) : null, addon: owners[p] ?? null, root: proot, items: r.items, files });
        }
    }
    finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    const { grade, lost } = compat(root, m);
    return {
        ...empty, name: m.name, version: m.version, addon: m.addon ?? null, grade, parts,
        options: Object.entries(m.options).map(([k, o]) => ({ name: k, type: o.type, default: o.default, label: o.label ?? null })),
        env: m.env, addons, problems: sortProblems(problems).map((p) => ({ ...p, message: p.message.replaceAll(`${root}${path.sep}`, '') })), lost, // 빌드 사유에 든 절대 경로를 줄인다
    };
}
const sortProblems = (ps) => [...ps.filter((p) => p.level === 'error'), ...ps.filter((p) => p.level === 'warning')];
/** "<part>/<경로>[ [n]]: 사유" → file 과 message. 경로 꼴이 아니면 줄 전체가 message */
function splitLine(level, line) {
    const x = /^([^\s:]+?)( \[\d+\])?: ([\s\S]*)$/.exec(line);
    return x && x[1].includes('/') ? { level, file: x[1], message: x[2] ? `${x[2].trim()} ${x[3]}` : x[3] } : { level, file: null, message: line };
}
const MANIFEST_KEYS = new Set(['name', 'version', 'options', 'parts', 'env', 'addon']);
const PART_KEYS = new Set(['required', 'default', 'when', 'files']);
const FILE_KEYS = new Set(['url', 'sha256', 'os', 'arch', 'to']);
const OPTION_KEYS = new Set(['type', 'default', 'label']);
/** manifest 의 모르는 칸 — 오타는 형식이 조용히 무시한다 */
function manifestWarnings(dir, prefix) {
    const file = manifestFile(dir);
    const j = file ? readJson(path.join(dir, file)) : undefined;
    if (!isObj(j))
        return [];
    const out = [];
    const unknown = (keys, known, where) => {
        for (const k of keys)
            if (!known.has(k))
                out.push({ level: 'warning', file, message: `${prefix}unknown key ${where}${k} (known: ${[...known].join(', ')})` });
    };
    unknown(Object.keys(j), MANIFEST_KEYS, '');
    if (isObj(j.parts))
        for (const [p, v] of Object.entries(j.parts))
            if (isObj(v)) {
                unknown(Object.keys(v), PART_KEYS, `parts.${p}.`);
                if (Array.isArray(v.files))
                    v.files.forEach((f, i) => { if (isObj(f))
                        unknown(Object.keys(f), FILE_KEYS, `parts.${p}.files[${i}].`); });
            }
    if (isObj(j.options))
        for (const [o, v] of Object.entries(j.options))
            if (isObj(v))
                unknown(Object.keys(v), OPTION_KEYS, `options.${o}.`);
    return out;
}
/** 임시 빌드의 report.json → problems. partDir 는 part 이름 → 그 part 의 root */
function reportProblems(r, partDir) {
    const out = [];
    const missing = r.toolMissing;
    for (const d of r.dropped) {
        if (/^skills\/[^/]+: alias /.test(d))
            continue; // 별칭은 aliasErrors 가 같은 것을 알린다
        if (/^[^\s:]+$/.test(d)) { // 파일째 뺀 것 — 문법이 깨졌거나 꼴이 틀림
            out.push({ level: 'error', file: d, message: /(^|\/)hooks\/hooks\.json$/.test(d) && !d.includes('/raw/claude/')
                    ? 'must be {"hooks": [...]} (the Claude format goes in raw/claude/hooks/hooks.json): the build leaves this file out'
                    : 'is not a valid JSON object: the build leaves this file out' });
            continue;
        }
        const x = splitLine('error', d);
        out.push({ ...x, message: `${x.message}: the build leaves this entry out` });
    }
    for (const f of [...(r.scripts?.failed ?? []), ...(r.commands?.failed ?? [])])
        if (!missing || !f.endsWith(missing))
            out.push(splitLine('error', f));
    for (const w of [...(r.scripts?.warnings ?? []), ...(r.commands?.warnings ?? [])])
        out.push(splitLine('warning', w));
    for (const o of r.overridden) {
        const x = /^(.*) \((\S+) → (\S+)\)$/.exec(o);
        if (!x) {
            out.push({ level: 'warning', file: null, message: `overridden: ${o}` });
            continue;
        }
        const [, what, from, to] = x;
        const mcp = /^\.mcp\.json (.+)$/.exec(what);
        if (mcp) {
            out.push({ level: 'warning', file: `${to}/.mcp.json`, message: `MCP server ${mcp[1]} overrides the one in part ${from}` });
            continue;
        }
        const rel = what === 'session.json' ? 'raw/claude/session.json' : fs.existsSync(path.join(partDir(to), to, what)) ? what : `raw/claude/${what}`;
        out.push({ level: 'warning', file: `${to}/${rel}`, message: `overrides ${what} of part ${from}` });
    }
    for (const s of r.instructions.skipped)
        if (/\(no boolean option /.test(s))
            out.push(splitLine('warning', s));
    if (missing)
        out.push({ level: 'warning', file: null, message: `js/ts hooks and commands were not checked: ${missing}` });
    return out;
}
/** 묶은 js/ts 훅(claude·codex 표)과 명령(claude 표)의 tsc 검사 — 같은 진단이 두 하네스에 나오면 한 줄로 */
async function typeWarnings(root, m, scripts, commands, stateDir) {
    const byRoot = new Map();
    const add = (src, kind) => {
        const r = partRoot(root, m, src.split('/')[0]);
        if (!byRoot.has(r))
            byRoot.set(r, { scripts: [], commands: [] });
        byRoot.get(r)[kind].push(path.join(r, src));
    };
    scripts.forEach((s) => add(s.src, 'scripts'));
    commands.forEach((c) => add(c.src, 'commands'));
    const seen = new Map();
    let skipped = null;
    for (const [base, f] of byRoot)
        for (const r of [await checkScripts(f.scripts, ['claude', 'codex'], stateDir, base), await checkScripts(f.commands, ['claude'], stateDir, base)]) {
            skipped ??= r.skipped;
            for (const [h, ws] of Object.entries(r.warnings))
                for (const w of ws ?? [])
                    seen.set(w, [...(seen.get(w) ?? []), h === 'codex' ? 'codex export' : h]);
        }
    const out = [...seen].map(([w, hs]) => {
        const x = /^(.+?):(\d+): ([\s\S]*)$/.exec(w);
        return x ? { level: 'warning', file: x[1], message: `line ${x[2]}: ${x[3]} (${hs.join(', ')})` } : { level: 'warning', file: null, message: `${w} (${hs.join(', ')})` };
    });
    if (skipped)
        out.push({ level: 'warning', file: null, message: `type check skipped: ${skipped}` });
    return out;
}
/** 글 파일의 내용 — 파일당 TEXT_MAX, 모두 합쳐 TEXT_BUDGET 까지. NUL 이 있으면 바이너리로 보고 넣지 않는다 */
function texter() {
    let left = TEXT_BUDGET;
    return (body) => {
        const b = typeof body === 'string' ? Buffer.from(body) : body;
        if (b.includes(0))
            return {};
        if (left <= 0)
            return { truncated: true };
        const n = Math.min(b.length, TEXT_MAX, left);
        left -= n;
        return { text: b.subarray(0, n).toString('utf8'), ...(n < b.length ? { truncated: true } : {}) };
    };
}
/** skill 폴더 바로 아래의 SKILL.*.md (SKILL.md 자신은 빼고) */
const VARIANT = /^SKILL\.[^/]+\.md$/;
const KIND_ORDER = ['skill', 'instruction', 'hook', 'command', 'mcp', 'flow', 'agent', 'bin', 'raw', 'file'];
/** part 폴더의 든 것과 그 파일만 보면 아는 문제 — skill·명령·flow 폴더 안의 다른 파일과 훅이 부르는 스크립트는 그 항목에 속한다 */
function partItems(root, part, scripts, commands, text, checkFlow) {
    const pdir = path.join(root, part);
    const files = walk(pdir);
    const used = new Set();
    const items = [], problems = [];
    const warn = (rel, message) => problems.push({ level: 'warning', file: `${part}/${rel}`, message });
    const read = (rel) => fs.readFileSync(path.join(pdir, rel));
    const item = (kind, rel, name, more = {}, body = read(rel)) => {
        items.push({ kind, name, description: null, detail: null, file: `${part}/${rel}`, only: rel.startsWith('raw/claude/') ? 'claude' : rel.startsWith('raw/pi/') ? 'pi' : null, ...text(body), ...more });
        used.add(rel);
    };
    const claim = (prefix) => { for (const f of files)
        if (f.startsWith(prefix))
            used.add(f); };
    const fm = (rel) => frontmatter(read(rel).toString('utf8')).fields;
    for (const base of ['', 'raw/claude/'])
        for (const rel of files) {
            const s = new RegExp(`^${base}skills/([^/]+)/SKILL\\.md$`).exec(rel);
            if (!s)
                continue;
            const f = fm(rel);
            if (!f.description)
                warn(rel, 'no description: harnesses fall back to the first line of the body');
            const dir = `${base}skills/${s[1]}/`;
            const variants = files.filter((x) => x.startsWith(dir) && VARIANT.test(x.slice(dir.length))).sort().map((x) => ({ file: `${part}/${x}`, ...text(read(x)) }));
            item('skill', rel, f.name || s[1], { description: f.description || null, detail: f.aliases ? `aliases ${f.aliases.replace(/^\[|\]$/g, '')}` : null, ...(variants.length ? { variants } : {}) });
            claim(dir);
        }
    for (const rel of files) {
        if (!/^instructions\/[^/]+\.md$/.test(rel))
            continue;
        const f = fm(rel);
        const extra = Object.keys(f).filter((k) => k !== 'if');
        if (extra.length)
            warn(rel, `only "if" is read from the front matter: ${extra.join(', ')} ignored`);
        item('instruction', rel, path.basename(rel, '.md'), { detail: f.if ? `if ${f.if}` : null });
    }
    const hooks = readJson(path.join(pdir, 'hooks/hooks.json'));
    if (isObj(hooks) && Array.isArray(hooks.hooks)) {
        used.add('hooks/hooks.json');
        for (const [i, e] of hooks.hooks.entries()) {
            if (!isObj(e))
                continue;
            if (e.type === 'script' && typeof e.file === 'string' && e.file) {
                const rel = path.relative(pdir, path.resolve(pdir, e.file)).split(path.sep).join('/');
                if (!files.includes(rel))
                    continue; // 없는 파일은 빌드 보고가 알린다
                const regs = scripts.find((x) => x.src === `${part}/${rel}`)?.regs?.claude ?? [];
                item('hook', rel, rel, { detail: regs.map((r) => `${r.event}${r.matcher ? `(${r.matcher})` : ''}`).join(' · ') || null });
            }
            else if (e.type === 'command' && typeof e.event === 'string') {
                item('hook', 'hooks/hooks.json', e.event, { detail: `${typeof e.matcher === 'string' ? `(${e.matcher}) ` : ''}${e.command ?? ''}`, at: ['hooks', i] }, JSON.stringify(e, null, 2));
            }
        }
    }
    const raw = readJson(path.join(pdir, 'raw/claude/hooks/hooks.json'));
    if (isObj(raw) && isObj(raw.hooks)) {
        used.add('raw/claude/hooks/hooks.json');
        for (const [ev, groups] of Object.entries(raw.hooks))
            if (Array.isArray(groups))
                for (const [i, g] of groups.entries()) {
                    const cmds = isObj(g) && Array.isArray(g.hooks) ? g.hooks.map((h) => h?.command).filter((c) => typeof c === 'string') : [];
                    item('hook', 'raw/claude/hooks/hooks.json', ev, { detail: `${isObj(g) && typeof g.matcher === 'string' && g.matcher ? `(${g.matcher}) ` : ''}${cmds.join(' ; ')}`, at: ['hooks', ev, i] }, JSON.stringify(g, null, 2));
                }
    }
    for (const rel of files) {
        const c = /^commands\/([^/]+)\/COMMAND\.(ts|js)$/.exec(rel);
        if (!c)
            continue;
        const built = commands.find((x) => x.src === `${part}/${rel}`);
        item('command', rel, `/${c[1]}`, { description: built?.description || null, detail: built?.argumentHint || null });
        claim(`commands/${c[1]}/`);
    }
    for (const rel of files) {
        const c = /^raw\/claude\/commands\/(.+)\.md$/.exec(rel);
        if (c)
            item('command', rel, `/${c[1].replaceAll('/', ':')}`, { description: fm(rel).description || null });
    }
    for (const rel of ['.mcp.json', 'raw/claude/.mcp.json']) {
        const j = readJson(path.join(pdir, rel));
        if (!isObj(j))
            continue;
        used.add(rel);
        const wrapped = isObj(j.mcpServers);
        for (const [name, def] of Object.entries(wrapped ? j.mcpServers : j)) {
            const t = mcpTransport(def);
            const d = def;
            item('mcp', rel, name, { detail: t === 'stdio' ? [d.command, ...(Array.isArray(d.args) ? d.args : [])].join(' ') : t === 'http' ? `http ${d.url}` : t, at: wrapped ? ['mcpServers', name] : [name] }, JSON.stringify(def, null, 2));
        }
    }
    for (const rel of files) {
        const f = /^flows\/([^/]+)\/FLOW\.ya?ml$/.exec(rel);
        if (!f)
            continue;
        const body = read(rel).toString('utf8');
        if (checkFlow)
            try {
                checkFlow(body, path.join(pdir, rel));
            }
            catch (e) {
                problems.push({ level: 'error', file: `${part}/${rel}`, message: e.message.replace(`${path.join(pdir, rel)}: `, '') });
            }
        const d = /^description:[ \t]*(.+)$/m.exec(body)?.[1].trim().replace(/^(['"])(.*)\1$/, '$2') ?? null;
        item('flow', rel, f[1], { description: d });
    }
    for (const rel of files) {
        const a = /^(?:raw\/claude\/agents\/|flows\/([^/]+)\/agents\/)([^/]+)\.md$/.exec(rel);
        if (!a)
            continue;
        const f = fm(rel);
        if (!a[1] && (!f.name || !f.description))
            warn(rel, 'Claude does not load a subagent without name and description in the front matter');
        item('agent', rel, f.name || a[2], { description: f.description || null, detail: a[1] ? `flow ${a[1]}` : null });
    }
    for (const rel of files) {
        if (used.has(rel))
            continue;
        const kind = /^(raw\/claude\/)?bin\//.test(rel) ? 'bin' : rel.startsWith('raw/') ? 'raw' : 'file';
        if (kind === 'bin' && process.platform !== 'win32' && !(fs.statSync(path.join(pdir, rel)).mode & 0o111))
            warn(rel, 'not executable: harnesses put bin/ on PATH');
        item(kind, rel, rel.replace(/^(raw\/claude\/)?bin\//, ''));
    }
    items.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
    return { items, problems };
}
/** ${CLAUDE_PLUGIN_ROOT}/<경로> 가 빌드한 Claude 플러그인 폴더에 없으면 경고 — 명령(플러그인 폴더에 들지 않는다)과 raw/pi 는 보지 않는다 */
function rootRefs(root, part, plugin) {
    const out = [];
    const pdir = path.join(root, part);
    for (const rel of walk(pdir)) {
        if (rel.startsWith('commands/') || rel.startsWith('raw/pi/'))
            continue;
        const b = fs.readFileSync(path.join(pdir, rel));
        if (b.includes(0) || b.length > 1024 * 1024)
            continue;
        const seen = new Set();
        for (const x of b.toString('utf8').matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^\s"'`)\]}>,;|&]+)/g)) {
            const ref = x[1].replace(/[.:]+$/, '');
            if (!ref || /[$*]/.test(ref) || seen.has(ref))
                continue;
            seen.add(ref);
            if (!fs.existsSync(path.join(plugin, ref)))
                out.push({ level: 'warning', file: `${part}/${rel}`, message: `\${CLAUDE_PLUGIN_ROOT}/${ref} does not exist in the built plugin` });
        }
    }
    return out;
}
/** 사람용 출력 — 내용(text)은 찍지 않는다 */
export function inspectText(r) {
    const cut = (s, n = 60) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
    const where = r.from === 'folder' ? `folder ${r.root}` : `${r.from}${r.source ? `  source ${r.source}` : ''}`;
    const lines = [[r.name, r.version ?? '?', r.grade, where].filter(Boolean).join('  ')];
    if (r.addon)
        lines.push(`addon of ${r.addon.base} ${r.addon.version}`);
    const width = Math.min(24, Math.max(0, ...r.parts.flatMap((p) => p.items.map((i) => i.name.length))));
    for (const p of r.parts) {
        const tags = [p.required ? 'required' : !p.default ? 'off by default' : null, p.when ? `when ${p.when}` : null, p.addon ? `addon ${p.addon}` : null].filter(Boolean);
        lines.push(`part ${p.name}${tags.length ? ` (${tags.join(', ')})` : ''}`);
        if (!p.items.length && !p.files.length)
            lines.push('  (empty)');
        for (const f of p.files)
            lines.push(`  ${'external'.padEnd(11)} ${[typeof f.to === 'string' ? f.to : Object.values(f.to).join(', '), f.platform, f.state, f.url].join('  ')}`);
        for (const i of p.items)
            lines.push(`  ${i.kind.padEnd(11)} ${[i.name.padEnd(width), i.detail && cut(i.detail, 40), i.description && cut(i.description), i.only && `(${i.only} only)`, i.file, i.variants && `+ ${i.variants.map((v) => path.posix.basename(v.file)).join(', ')}`].filter(Boolean).join('  ')}`);
    }
    if (r.options.length)
        lines.push(`options  ${r.options.map((o) => `${o.name} ${o.type} ${JSON.stringify(o.default)}${o.label ? ` (${o.label})` : ''}`).join(' · ')}`);
    if (Object.keys(r.env).length)
        lines.push(`env      ${Object.entries(r.env).map(([k, v]) => `${k}=${v}`).join(' · ')}`);
    if (r.addons.length)
        lines.push(`addons   ${r.addons.map((a) => `${a.name} ${a.version}${a.on ? '' : ` (left out: ${a.why})`}`).join(' · ')}`);
    const n = (level) => r.problems.filter((p) => p.level === level).length;
    lines.push(r.problems.length ? `problems  ${n('error')} errors · ${n('warning')} warnings` : 'problems  none');
    for (const p of r.problems)
        lines.push(`  ${p.level.padEnd(8)} ${p.file ? `${p.file}: ` : ''}${p.message}`);
    for (const [h, l] of Object.entries(r.lost))
        if (l.length)
            lines.push(`lost in ${h}: ${l.join('; ')}`);
    return lines.join('\n');
}
