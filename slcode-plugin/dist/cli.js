#!/usr/bin/env node
// slcode-plugin 명령 (ticket slcode-plugin-split) — `slcode-plugin <add|update|remove|set|list|export|hook> …`. `slcode plugin …` 도 같은 함수(pluginCommand)를 부른다.
// 쓰는 쪽(superlite-for-agents)은 자기 폴더에 넣어 간 사본을 자기 node 로 부른다: `<node> <사본>/dist/cli.js add <폴더>`. 결과는 stdout 에 사람이 읽는 글, --json 이면 JSON.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addPlugin, agentPaths, exportPlugin, listPlugins, orphanAddons, refreshLauncher, removePlugin, scriptWarnings, setPlugin, updatePlugin } from './agentPlugins.js';
import { defaultStateDir } from './paths.js';
import { inspectPlugin, inspectText } from './agentInspect.js';
import { newPlugin } from './agentEdit.js';
import { PLUGIN_VERSION } from './launcher.js';
const print = (o) => console.log(JSON.stringify(o, null, 2));
/** plugin 하위 명령 하나. usage 는 인자가 틀렸을 때 부른다(돌아오지 않는다). tag 는 stderr 경고 줄의 머리. checkFlow 는 inspect 의 FLOW.yaml 검사 — slcode 가 준다 (ticket plugin-inspect) */
export async function pluginCommand(sub, args, flags, dir, usage, tag = 'slcode-plugin', builtinRoot, checkFlow) {
    const err = (msg) => console.error(`[${tag}] ${msg}`);
    /** 빌드한 js/ts 훅의 보고 — 빼거나 고칠 것과 하네스별 tsc 검사 경고를 stderr 에 (ticket slcode-agent-plugin-script-portable). 경고일 뿐 빌드는 그대로 */
    const scriptReport = async (name, build) => {
        const lines = await scriptWarnings(name, build, dir);
        if (lines.length)
            err(`${name}: js/ts hooks\n${lines.join('\n')}`);
    };
    try {
        refreshLauncher(agentPaths(dir));
    }
    catch { } // 이 사본의 node 로 훅 런처를 맞춘다 (launcher.ts)
    /** 결과 — 기본은 사람이 읽는 글, --json 이면 객체 그대로 (export·list·inspect 와 같은 규칙, ticket agent-toolkit-adopt) */
    const show = (r, text) => { if (flags.json)
        print(r);
    else
        console.log(text); };
    if (sub === 'add' || sub === 'update') { // update 는 기록된 출처에서 다시 (ticket slcode-plugin-manager-add)
        if (args.length !== 1)
            usage(sub === 'add' ? 'plugin add <folder|github url> [--strict]' : 'plugin update <name> [--strict]');
        // --strict: 설치할 폴더를 먼저 검사해 오류가 하나라도 있으면 설치하지 않는다 — 플러그인 창의 설치·업데이트 (ticket plugin-editor, 사용자 2026-12-12)
        const check = flags.strict ? async (folder) => {
            const errors = (await inspectPlugin(folder, dir, { builtinRoot, checkFlow })).problems.filter((p) => p.level === 'error');
            if (errors.length)
                throw new Error(`not installed: ${errors.length} error(s) — ${errors.map((p) => `${p.file ?? '-'}: ${p.message}`).join('; ')}`);
        } : undefined;
        const r = sub === 'add' ? await addPlugin(args[0], dir, process.env, undefined, check) : await updatePlugin(args[0], dir, process.env, check);
        show(r, addText(r, sub));
        if (r.build)
            await scriptReport(r.base ?? r.name, r.build);
        return;
    }
    if (sub === 'new') { // 빈 템플릿을 만들고 설치까지 (ticket plugin-editor)
        if (args.length !== 1)
            usage('plugin new <folder>');
        const r = await newPlugin(args[0], dir);
        show(r, addText(r, 'new'));
        return;
    }
    if (sub === 'remove') {
        if (args.length !== 1)
            usage('plugin remove <name> [--cascade]');
        const r = await removePlugin(args[0], dir, process.env, !!flags.cascade);
        show(r, [r.removed ? `${r.name} 를 지웠습니다` : `${r.name} 는 설치되어 있지 않습니다`, ...(r.addons?.length ? [`  함께 지운 애드온: ${r.addons.join(', ')}`] : []), ...exportLines(r.exports, '해제')].join('\n'));
        return;
    }
    if (sub === 'set') {
        if (args.length < 2)
            usage('plugin set <name> <part>=on|off <option>=<value> ...');
        const r = await setPlugin(args[0], args.slice(1), dir);
        show(r, [`${r.name} 설정을 바꿨습니다 (빌드 ${r.build})`, ...exportLines(r.exports, '갱신')].join('\n'));
        await scriptReport(r.name, r.build);
        return;
    }
    if (sub === 'export') {
        if (args.length !== 1 || !flags.to?.length)
            usage('plugin export <name> --to claude|codex ... [--remove]');
        const rs = await exportPlugin(args[0], flags.to, !!flags.remove, dir);
        if (flags.json) {
            print(rs);
            return;
        }
        for (const r of rs) {
            const lines = r.removed ? [`${r.harness}: ${r.name}@slcode export 를 해제했습니다`]
                : r.build ? [`${r.harness}${r.harness === 'codex' ? ' (restricted)' : ''}: ${r.name}@slcode 로 export 했습니다 (빌드 ${r.build})`] : [`${r.harness}: ${r.name} 는 export 되어 있지 않습니다`];
            if (r.build && r.harness === 'codex')
                lines.push('  일부 기능만 지원하며 의도대로 동작하지 않을 수 있습니다.', '  codex 를 띄울 때 나오는 훅 검토 화면에서 Trust all and continue 를 고르면 지시문과 훅이 돕니다. 플러그인을 리빌드한 뒤에도 한 번 더 묻습니다.');
            if (r.build && r.harness === 'claude')
                lines.push('  열린 claude 세션은 /reload-plugins 로 싣습니다. 지시문은 새 세션부터 적용됩니다.');
            if (r.warning)
                lines.push(`  warning: ${r.warning.text}`, `    undo: ${r.warning.undo}`);
            if (r.excluded.length)
                lines.push(`  빠지거나 다르게 도는 것:`, ...r.excluded.map((x) => `    - ${x}`));
            lines.push(...r.notes.filter((n) => n !== 'not exported').map((n) => `  참고: ${n}`));
            console.log(lines.join('\n'));
        }
        return;
    }
    if (sub === 'inspect') { // 든 것과 오류·경고 (ticket plugin-inspect) — 검사를 마치면 오류가 있어도 0
        if (args.length !== 1)
            usage('plugin inspect <name|folder> [--json]');
        const r = await inspectPlugin(args[0], dir, { builtinRoot, checkFlow });
        if (flags.json)
            print(r);
        else
            console.log(inspectText(r));
        return;
    }
    if (sub !== 'list')
        usage('plugin new|add|update|remove|set|list|inspect|export');
    const rows = listPlugins(dir, builtinRoot);
    if (flags.json) {
        print(rows);
        return;
    }
    const orphans = orphanAddons(dir);
    if (!rows.length && !orphans.length) {
        console.log('(no agent plugins)');
        return;
    }
    for (const r of rows) {
        const lost = Object.entries(r.lost).filter(([, l]) => l.length);
        const build = (h) => {
            const rep = r.reports[h];
            return rep ? `  ${h} build ${rep.build}  instructions ${rep.instructions.used.length}${[rep.overridden.length && `overridden ${rep.overridden.join('; ')}`, rep.dropped.length && `dropped ${rep.dropped.join('; ')}`, rep.lost.length && `lost ${rep.lost.join('; ')}`].filter(Boolean).map((x) => ` · ${x}`).join('')}` : `  ${h} build -`;
        };
        if (r.builtin) { // 설치하지 않은 내장 플러그인 — 빌드·export 기록이 없다. 켜고 끄기는 프로필 (ticket slcode-builtin-orchestrate)
            console.log([`${r.name} ${r.version}  ${r.grade ?? '?'}  builtin`, `  parts    ${r.parts.map((x) => `${x.name}${x.required ? '(required)' : ''} ${x.on ? 'on' : 'off'}${x.when ? ` (when ${x.when})` : ''}`).join(' · ') || '-'}`, ...(r.options.length ? [`  options  ${r.options.map((o) => `${o.name}=${JSON.stringify(o.value)}`).join(' · ')}`] : []), ...lost.map(([h, l]) => `  lost in ${h}: ${l.join('; ')}`)].join('\n'));
            continue;
        }
        console.log([
            `${r.name} ${r.version}  ${r.grade ?? '?'}`,
            `  parts    ${r.parts.map((x) => `${x.name}${x.required ? '(required)' : ''} ${x.on ? 'on' : 'off'}${x.addon ? ` (addon ${x.addon})` : ''}${x.when ? ` (when ${x.when})` : ''}`).join(' · ') || '-'}`,
            ...(r.addons.length ? [`  addons   ${r.addons.map((a) => `${a.name} ${a.version}${a.on ? '' : ` (left out: ${a.why})`}`).join(' · ')}`] : []),
            ...(r.options.length ? [`  options  ${r.options.map((o) => `${o.name}=${JSON.stringify(o.value)}${o.label ? ` (${o.label})` : ''}`).join(' · ')}`] : []),
            ...lost.map(([h, l]) => `  lost in ${h}: ${l.join('; ')}`),
            build('claude'),
            build('codex'),
            `  export   ${r.exports.join(' · ') || '-'}`,
        ].join('\n'));
    }
    for (const a of orphans)
        console.log(`${a.name} ${a.version}  addon of ${a.base}, which is not installed (not loaded)`);
}
/** add·update·new 의 글 — 바뀐 것, 하네스별 빠지는 것, 뺀 애드온, 다시 이은 export */
function addText(r, sub) {
    const who = r.base ? `${r.name} ${r.version} (${r.base} 의 애드온)` : `${r.name} ${r.version}`;
    const head = !r.changed ? `${who}: 바뀐 것이 없습니다` : `${who} 를 ${sub === 'new' ? '만들고 설치했습니다' : sub === 'update' ? '업데이트했습니다' : '설치했습니다'}${r.build ? ` (빌드 ${r.build})` : ''}`;
    const lost = Object.entries(r.lost).filter(([, l]) => l.length).map(([h, l]) => `  ${h} 에서 빠지는 것: ${l.join('; ')}`);
    return [head, ...lost, ...(r.leftOut ?? []).map((x) => `  ${x}`), ...exportLines(r.exports, '갱신')].join('\n');
}
/** 설치·설정·지우기에 따라 다시 잇거나 푼 export */
const exportLines = (rs, verb) => (rs?.length ? [`  export ${verb}: ${rs.map((x) => x.harness).join(', ')}`, ...rs.flatMap((x) => x.notes.filter((n) => n !== 'not exported').map((n) => `  참고: ${n}`))] : []);
const HELP = `slcode-plugin ${PLUGIN_VERSION} — slcode 플러그인을 설치하고 터미널의 claude·codex 에 export 한다
  new <folder>                   빈 플러그인(slcode-plugin.json 과 part main)을 만들고 설치한다. 이름은 폴더 이름
  add <folder|github url> [--strict]
                                 slcode-plugin.json(애드온은 slcode-addon.json)이 있는 원본 폴더를 설치한다. 같은 내용이면 아무것도 하지 않는다
                                 https://github.com/<owner>/<repo>[/tree/<브랜치·태그>[/<하위 폴더>]] 는 git 으로 받아 설치한다
                                 고장 난 부분(깨진 훅 등)은 빼고 설치한다. --strict 면 inspect 에 오류가 있을 때 설치하지 않는다
                                 manifest 의 외부 파일(parts.<part>.files)은 이 머신 것만 받아 sha256 으로 확인한다. 다르거나 받지 못하면 설치하지 않는다
  update <name> [--strict]       설치할 때 준 폴더나 주소에서 다시 가져온다. 같은 내용이면 아무것도 하지 않는다
  remove <name> [--cascade]      설치와 설정, export 를 지운다 (없어도 성공). 의존하는 애드온이 있으면 --cascade 로 함께 지운다
  set <name> <part>=on|off <option>=<value> ...
                                 플러그인 기본 설정을 바꾼다 (필수 part 는 끌 수 없다)
  list [--json]                  설치한 플러그인, 호환 등급(full|partial)과 빠지는 것, part·옵션 값, 마지막 빌드 보고, export
  inspect <name|folder> [--json] part 별로 든 것(skill·지시문·훅·명령·MCP·flow·서브에이전트·bin)과 오류·경고, 하네스별 빠지는 것.
                                 / 가 들어가거나 . 으로 시작하면 설치하지 않은 폴더. --json 에는 파일 내용도 든다
  export <name> --to claude|codex ... [--remove] [--json]
                                 터미널에서 직접 띄우는 claude·codex 에 기본 설정의 빌드를 등록한다(마켓플레이스 slcode). 바꾼 설정·새 판은 다시 export 하지 않아도 반영된다
  hook <claude|codex> <plugin folder> <event>
                                 export 한 플러그인의 js/ts 훅을 한 번 돌린다 (훅 입력 JSON 은 stdin) — 훅 명령이 부르는 것
결과는 글로, --json 이면 JSON. 상태 폴더: --dir D, 없으면 $SLCODE_DIR, 없으면 ~/.local/state/slcode (slcode 와 같은 폴더). --version [--json]`;
/** 단독 진입 — argv 는 node·스크립트 뒤 */
export async function main(argv) {
    const flags = {};
    const pos = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--to')
            (flags.to ??= []).push(argv[++i] ?? '');
        else if (a === '--dir')
            flags.dir = argv[++i];
        else if (a === '--remove')
            flags.remove = true;
        else if (a === '--cascade')
            flags.cascade = true;
        else if (a === '--strict')
            flags.strict = true;
        else if (a === '--json')
            flags.json = true;
        else if (a === '--help' || a === '-h')
            flags.help = true;
        else if (a === '--version')
            flags.version = true;
        else
            pos.push(a);
    }
    if (flags.version) {
        console.log(flags.json ? JSON.stringify({ version: PLUGIN_VERSION }) : PLUGIN_VERSION);
        return 0;
    }
    const [cmd, ...rest] = pos;
    if (!cmd || flags.help) {
        console.log(HELP);
        return 0;
    }
    if (cmd === 'hook')
        return (await import('./hookMain.js')).main(rest);
    class Usage extends Error {
    }
    try {
        await pluginCommand(cmd, rest, flags, flags.dir ? path.resolve(flags.dir) : defaultStateDir(), (m) => { throw new Usage(m.replace(/^plugin /, '')); });
        return 0;
    }
    catch (e) {
        if (e instanceof Usage) {
            console.error(`usage: slcode-plugin ${e.message}`);
            return 2;
        }
        console.error(`error: ${e.message}`);
        return 1;
    }
}
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url))
    main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
