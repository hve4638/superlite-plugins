import { type ExternalFile, type Manifest } from './agentFormat.js';
/** 이 머신(OS·아키텍처)이 받는 항목인가 */
export declare const forHere: (f: ExternalFile) => boolean;
/** 플랫폼 글 — os·arch 가 없으면 any */
export declare const platformOf: (f: ExternalFile) => string;
/** to 의 한 줄(압축 안 경로 → 플러그인 안 경로)을 names 에 맞춘다 — [압축 안 경로, 플러그인 안 경로] 쌍. 하나에 맞지 않으면 error */
export declare function resolveKey(key: string, dest: string, names: string[]): {
    pairs: [string, string][];
    error: string | null;
};
/** 빌드가 놓을 것 — 플러그인 안 경로 → 캐시 파일과 그 식별자(<sha256> 또는 <sha256>.d/<압축 안 경로>). 캐시에 없는 항목은 missing 에 그 to 를 */
export declare function cachedLinks(dir: string, files: ExternalFile[]): {
    links: {
        rel: string;
        from: string;
        id: string;
    }[];
    missing: string[];
};
/** 하드링크 — 안 되면(다른 디스크 등) 복사 */
export declare function linkFile(from: string, to: string): void;
/** manifest 의 모든 part 에서 이 머신이 받을 항목 — part 를 끄고 켜는 것은 빌드(동기)라 켜지 않은 part 의 것도 받는다 */
export declare const wantedFiles: (m: Manifest) => ExternalFile[];
/** 받기·검증·꺼내기 — 캐시에 있는 것은 건너뛴다. 실패하면 사유를 던진다(설치하지 않는다). log 는 받기 시작을 알린다 */
export declare function fetchFiles(m: Manifest, dir: string, log?: (line: string) => void): Promise<void>;
/** 설치한 플러그인이 가리키지 않는 캐시를 지운다 — keep 은 쓰는 sha256. 막 받아 아직 설치하지 않은 것을 지키려고 graceMs 안에 바뀐 것은 남긴다 */
export declare function gcFiles(dir: string, keep: Set<string>, graceMs: number): string[];
