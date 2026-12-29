import playlistManager from './index';
import { CONTEXT_BRIDGE_KEY } from '../common/constant';
import type { SourceRequest, SourceResult } from '../common/sourceMigration';

const bridge = window[CONTEXT_BRIDGE_KEY as any] as unknown as {
    migrateSource(request: SourceRequest): Promise<SourceResult>;
};

export function migrateSource(request: SourceRequest): Promise<SourceResult> {
    return playlistManager.runAfterPendingWrites(() => bridge.migrateSource(request));
}
