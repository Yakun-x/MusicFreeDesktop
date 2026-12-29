interface Description {
    readonly title?: string;
    readonly artist?: string;
    readonly album?: string;
    readonly duration?: number | null;
}

interface Candidate extends Description {
    readonly id: string | number;
    readonly platform: string;
}

// 保留括号和版本名。去掉它们再作比较会把原版与现场、伴奏等不同录音合并。
function normalize(value: unknown): string {
    return typeof value === 'string'
        ? value
              .normalize('NFKC')
              .trim()
              .toLowerCase()
              .replace(/\s+/g, ' ')
              .replace(/[【〔[]/g, '(')
              .replace(/[】〕\]]/g, ')')
              .replace(/ *([()]) */g, '$1')
        : '';
}

function known(value: string): boolean {
    return (
        !!value &&
        !/^(?:[-_?…]+|未知(?:歌手|歌名|专辑|艺人|艺术家)?|群星|佚名|unknown(?: artist| album| title)?|various artists|n\/a|null|undefined)$/.test(
            value,
        )
    );
}

function describe(track: Description) {
    const title = normalize(track.title);
    const album = normalize(track.album);
    const names = normalize(track.artist).split(/\s*[,、;|/]\s*/);
    const artist = names.every(known) ? names.sort().join('\n') : '';
    const duration = track.duration;
    return {
        title,
        artist,
        album,
        duration:
            typeof duration === 'number' && duration > 0 && duration < 86400
                ? duration
                : null,
    };
}

function validId(id: unknown): boolean {
    if (typeof id === 'number') {
        return Number.isSafeInteger(id);
    }
    return (
        typeof id === 'string' &&
        id.trim() !== '' &&
        !/^(?:undefined|null|nan|infinity)$/i.test(id.trim())
    );
}

/**
 * 仅比较元数据，返回插件给出的原始对象，保留目标平台解析歌曲所需的扩展字段。
 * 排序分数只影响候选的展示顺序。只有明确且唯一的结果可以预选，最终仍由用户确认。
 */
function matchSources<T extends Candidate>(
    original: Description,
    hits: readonly T[],
    targetPlatform: string,
): { candidates: T[]; selected: T | null } {
    const source = describe(original);
    const rows = new Map<
        string,
        {
            item: T;
            score: number;
            plausible: boolean;
            exact: boolean;
            identity: string;
        }
    >();
    if (!targetPlatform.trim() || !Array.isArray(hits)) {
        return { candidates: [], selected: null };
    }
    for (const item of hits) {
        if (
            !item ||
            item.platform !== targetPlatform ||
            !validId(item.id) ||
            !normalize(item.title)
        ) {
            continue;
        }
        const next = describe(item);
        const id = String(item.id);
        const identity = JSON.stringify(next);
        const previous = rows.get(id);
        if (previous) {
            if (identity !== previous.identity) {
                previous.exact = false;
                previous.plausible = true;
            }
            continue;
        }
        const title = known(source.title) && source.title === next.title;
        const artist = !!source.artist && source.artist === next.artist;
        const album = known(source.album) && source.album === next.album;
        const delta =
            source.duration && next.duration
                ? Math.abs(source.duration - next.duration)
                : Infinity;
        const score =
            (title ? 50 : 0) +
            (artist ? 30 : 0) +
            (album ? 10 : 0) +
            (delta <= 2 ? 10 : delta <= 5 ? 5 : 0);
        rows.set(id, {
            item,
            score,
            identity,
            plausible: title && artist && (delta <= 5 || delta === Infinity),
            exact:
                title &&
                artist &&
                album &&
                delta <= 2 &&
                id.trim() !== '0',
        });
    }
    // 截断前检查所有候选，翻页展示上限不能掩盖重名版本。
    const ranked = Array.from(rows.values()).sort((a, b) => b.score - a.score);
    const first = ranked[0];
    return {
        candidates: ranked.slice(0, 10).map(row => row.item),
        selected:
            first?.exact && !ranked.slice(1).some(row => row.plausible)
                ? first.item
                : null,
    };
}

export { matchSources };
