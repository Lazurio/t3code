import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";

type Result = AtomCommandResult<unknown, unknown>;
type Claim = ReturnType<typeof ThreadUndo.begin>;
type Entry = {
  key: string;
  current: () => boolean;
  watch: (changed: () => void) => () => void;
  restore: ((current: () => boolean) => Promise<Result>) | undefined;
  offer: (claim: Claim, undo: () => Promise<Result>) => void;
};

// The existing notice coalesces consecutive settlements across hook instances.
// Keep one owner per item and publish only when the entire group has receipts.
export function makeHostedSettlementNotices(unavailable: () => Result) {
  type Member = Entry & { confirmed: boolean; claim: Claim; stop: () => void };
  let active: Member[] = [];
  let stopClaims: (() => void) | undefined;

  return (entry: Entry) => {
    const group = active;
    const current = () => group.every((item) => item.current());
    const close = () => {
      if (group !== active) return;
      active = [];
      stopClaims?.();
      stopClaims = undefined;
      for (const item of group) {
        item.stop();
        item.claim.finish();
      }
    };
    const changed = () => {
      if (!current() || group.some((item) => !item.claim.isCurrent())) close();
    };

    // Withdraw an already visible notice while another member is pending.
    // The old click handler must not see the enlarged group.
    stopClaims?.();
    if (group.every((item) => item.confirmed)) {
      for (const item of group) {
        item.claim.finish();
        item.claim = ThreadUndo.begin("settle", item.key);
      }
    }
    const member: Member = {
      ...entry,
      confirmed: false,
      claim: ThreadUndo.begin("settle", entry.key),
      stop: entry.watch(changed),
    };
    group.push(member);
    stopClaims = ThreadUndo.subscribe(changed);

    return (confirmed: boolean) => {
      if (group !== active) return;
      member.confirmed = confirmed;
      if (!confirmed || !current() || group.some((item) => !item.claim.isCurrent())) return close();
      if (!group.every((item) => item.confirmed)) return;
      if (!group.every((item) => item.restore)) return close();

      // The notice claims all items before invoking their callbacks. Share the
      // result so partial restoration can never announce a successful Undo.
      const run = async () => {
        let result: Result = unavailable();
        for (const item of group) {
          if (!current() || !item.restore) return unavailable();
          result = await item.restore(current);
          if (result._tag !== "Success") return result;
          if (!current()) return unavailable();
        }
        return result;
      };
      let result: Promise<Result> | undefined;
      const undo = () => (result ??= run());
      for (const item of group) item.offer(item.claim, undo);
    };
  };
}
