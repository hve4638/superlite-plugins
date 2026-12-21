import { type Harness } from './agentFormat.js';
import { type AddonState } from './agentAddons.js';
export type ItemKind = 'skill' | 'instruction' | 'hook' | 'command' | 'mcp' | 'flow' | 'agent' | 'bin' | 'raw' | 'file';
/** 든 것 하나 — file 은 part 의 root 기준 "<part>/<경로>". only 는 그 하네스만 받는 raw/ 의 것. text 는 글 파일의 내용(훅 command 항목·MCP 서버는 그 JSON).
 *  variants 는 skill 의 SKILL.md 옆에 있는 SKILL.*.md(예: SKILL.ko.md) — 하네스는 읽지 않는다. 어느 것이 번역본인지는 화면(slcode web/skilldoc.js)이 가린다:
 *  채팅의 스킬 미리보기와 같은 규칙을 한 곳에 두려고 (사용자 2026-12-11). 파일 이름 순.
 *  at 은 한 파일에 여럿이 든 항목(hooks.json 의 command 항목·raw/claude hooks.json 의 묶음·.mcp.json 서버)의 그 JSON 안의 위치 — 편집기가 그 항목만 바꾸고 뺀다 (ticket plugin-editor) */
export type InspectItem = {
    kind: ItemKind;
    name: string;
    description: string | null;
    detail: string | null;
    file: string;
    only: 'claude' | 'pi' | null;
    text?: string;
    truncated?: true;
    variants?: InspectVariant[];
    at?: (string | number)[];
};
export type InspectVariant = {
    file: string;
    text?: string;
    truncated?: true;
};
/** file 은 "<part>/<경로>"(part 의 root 기준)이거나 manifest 파일 이름, 가리킬 곳이 없으면 null */
export type InspectProblem = {
    level: 'error' | 'warning';
    file: string | null;
    message: string;
};
/** root 는 그 part 폴더가 있는 폴더 — 애드온을 합친 플러그인은 part 마다 다르다 */
export type InspectPart = {
    name: string;
    required: boolean;
    default: boolean;
    when: string | null;
    addon: string | null;
    root: string;
    items: InspectItem[];
    files: InspectFile[];
};
/** 외부 파일 하나 (ticket plugin-external-files) — to 는 manifest 그대로, platform 은 "<os>-<arch>"(빠진 칸은 any).
 *  state: ready 는 받아 sha256 을 확인한 것이 캐시에 있다(압축이면 적은 경로를 다 꺼냈다), missing 은 이 머신이 받을 것인데 아직 없다(설치하지 않은 폴더는 add 때 받는다), other platform 은 이 머신이 받지 않는다 */
export type InspectFile = {
    url: string;
    sha256: string;
    platform: string;
    to: string | Record<string, string>;
    state: 'ready' | 'missing' | 'other platform';
};
export type InspectResult = {
    name: string;
    /** manifest 를 읽지 못하면 null */
    version: string | null;
    /** installed 는 설치한 플러그인(설치 복사본, 애드온까지 합친다), builtin 은 내장, addon 은 설치한 애드온(그 폴더만), folder 는 설치하지 않은 폴더 */
    from: 'installed' | 'builtin' | 'addon' | 'folder';
    root: string;
    /** 설치할 때 준 폴더나 주소 */
    source: string | null;
    addon: {
        base: string;
        version: string;
    } | null;
    grade: 'full' | 'partial' | null;
    parts: InspectPart[];
    options: {
        name: string;
        type: string;
        default: unknown;
        label: string | null;
    }[];
    env: Record<string, string>;
    /** 이 플러그인에 합친 애드온 (설치한 플러그인만) */
    addons: AddonState[];
    problems: InspectProblem[];
    lost: Record<Harness, string[]>;
};
/** builtinRoot 는 내장 플러그인 폴더(slcode 가 준다). checkFlow 는 FLOW.yaml 검사 — 틀리면 던진다. flow 형식은 slcode 의 것이라 쓰는 쪽이 준다 */
export type InspectOptions = {
    builtinRoot?: string;
    checkFlow?: (text: string, file: string) => void;
};
/** / 나 \ 가 들어가거나 . 으로 시작하면 폴더 — 플러그인 이름은 . 으로 시작할 수 없고 / 를 담지 못한다 */
export declare const isFolderArg: (arg: string) => boolean;
export declare function inspectPlugin(target: string, stateDir?: string, opts?: InspectOptions): Promise<InspectResult>;
/** 사람용 출력 — 내용(text)은 찍지 않는다 */
export declare function inspectText(r: InspectResult): string;
