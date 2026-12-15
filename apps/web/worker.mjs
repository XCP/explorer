// Worker entry. OpenNext generates ./.open-next/worker.js before Wrangler
// bundles this file; it is the same handler plus edge probe short-circuiting,
// anonymous public HTML edge caching, and a regression guard on DOQueueHandler.
import handler, {
  DOQueueHandler as OpenNextQueue,
  DOShardedTagCache,
  BucketCachePurge,
} from "./.open-next/worker.js";
import { wrapWorkerHandler } from "./worker-edge-guard.mjs";

export default wrapWorkerHandler(handler);
export { DOShardedTagCache, BucketCachePurge };

export class DOQueueHandler extends OpenNextQueue {
  async executeRevalidation(message) {
    const wasRetrying = this.routeInFailedState.has(message.MessageDeduplicationId);
    await super.executeRevalidation(message);
    if (wasRetrying && !this.disableSQLite && !this.routeInFailedState.has(message.MessageDeduplicationId)) {
      this.sql.exec("DELETE FROM failed_state WHERE id = ?", message.MessageDeduplicationId);
    }
  }
}
