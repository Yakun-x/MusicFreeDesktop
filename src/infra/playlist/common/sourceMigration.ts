/** 歌单换源仅处理用户歌单，同一曲目在多张歌单里只需匹配一次。 */
export interface SourceTrack {
    platform: string;
    id: string;
    title: string;
    artist: string;
    album: string;
    duration: number | null;
    sheets: string[];
}

export interface SourceSnapshot {
    revision: string;
    tracks: SourceTrack[];
}

export interface SourceChange {
    id: string;
    item: IMusic.IMusicItem;
}

export interface SourcePlan {
    type: 'apply';
    sheetIds: string[];
    revision: string;
    source: string;
    target: string;
    changes: SourceChange[];
    /** 必须与确认时显示的合并条数一致。 */
    merges: number;
}

export type SourceRequest =
    | { type: 'read'; sheetIds: string[] }
    | { type: 'check'; items: IMusic.IMusicItemBase[] }
    | SourcePlan;
export type SourceResult =
    | { status: 'ready'; snapshot: SourceSnapshot }
    | { status: 'checked' | 'conflict'; conflicts: string[] }
    | { status: 'saved'; updated: number; merged: number }
    | { status: 'stale' | 'invalid' | 'failed' };

/** 同一张歌单已有目标时保留目标位置，用户确认前先展示会合并的条数。 */
export function sourceSummary(
    tracks: SourceTrack[],
    source: string,
    target: string,
    changes: SourceChange[],
) {
    const originals = new Map<string, string[]>();
    const destinations = new Map<string, Set<string>>();
    for (const track of tracks) {
        if (track.platform === source) originals.set(track.id, track.sheets);
        if (track.platform === target) destinations.set(track.id, new Set(track.sheets));
    }
    let merges = 0;
    const sheets = new Set<string>();
    const seen = new Set<string>();
    const duplicate = new Set<string>();
    for (const { id, item } of changes) {
        if (seen.has(item.id)) duplicate.add(item.id);
        seen.add(item.id);
        const existing = destinations.get(item.id);
        for (const sheet of originals.get(id) ?? []) {
            sheets.add(sheet);
            if (existing?.has(sheet)) merges++;
        }
    }
    return { merges, duplicate, sheets: sheets.size };
}
