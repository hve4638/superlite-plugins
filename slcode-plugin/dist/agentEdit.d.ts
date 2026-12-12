import { type AddResult } from './agentPlugins.js';
export type ItemKind = 'skill' | 'instruction' | 'hook' | 'hookCommand' | 'command' | 'mcp' | 'flow' | 'agent';
/** 화면이 바로 열 새 항목 — inspect 항목과 같은 꼴의 일부 */
export type NewItem = {
    kind: string;
    name: string;
    file: string;
    text: string;
    at?: (string | number)[];
};
export type ManifestOp = {
    addPart: string;
} | {
    removePart: string;
} | {
    addOption: {
        name: string;
        type: 'boolean' | 'string' | 'number';
        default?: unknown;
        label?: string;
    };
} | {
    removeOption: string;
};
/** 고칠 원본 폴더 — 설치한 플러그인의 출처가 지금 있는 폴더일 때만 */
export declare function editRoot(name: string, stateDir?: string): string;
/** slcode plugin new <폴더> — 빈 템플릿(manifest 와 빈 main/)을 만들고 설치까지 */
export declare function newPlugin(dir: string, stateDir?: string, env?: NodeJS.ProcessEnv): Promise<AddResult>;
/** 복사해서 고치기 — 설치본이나 내장 원본을 dir 에 복사하고 그 폴더로 설치한다. 출처가 그 폴더로 바뀐다 */
export declare function copyPlugin(name: string, dir: string, stateDir?: string, env?: NodeJS.ProcessEnv, builtinRoot?: string, install?: (dir: string) => Promise<AddResult>): Promise<AddResult>;
/** 파일 하나를 쓴다. at 이 있으면 그 JSON 파일의 그 위치만 text(JSON)로 바꾼다 */
export declare function saveItem(name: string, file: string, text: string, at?: (string | number)[] | null, stateDir?: string): void;
/** 새 항목을 빈 틀로 만든다 */
export declare function addItem(name: string, part: string, kind: ItemKind, item: string, stateDir?: string): NewItem;
/** 항목을 지운다 — at 이면 그 JSON 위치만, skill·명령·flow 는 폴더째, 훅 스크립트는 파일과 그것을 가리키는 hooks.json 항목 */
export declare function removeItem(name: string, file: string, at?: (string | number)[] | null, stateDir?: string): void;
/** manifest 원문 — 화면이 판·required·when·env 같은 칸을 글로 고칠 때 읽는다(쓰기는 saveItem) */
export declare function manifestText(name: string, stateDir?: string): string;
/** part·옵션 고치기 — 결과 manifest 를 parseManifest 로 확인한 뒤에만 쓴다 */
export declare function editManifest(name: string, op: ManifestOp, stateDir?: string): void;
