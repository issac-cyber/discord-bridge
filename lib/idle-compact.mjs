// idle-compact.mjs — decide whether an idle channel's session should be compacted now.
//
// Called from the bridge's periodic sweep. Pure rule so it can be unit-tested:
//   - the channel has had an interaction (lastInterAt)
//   - it has been quiet for at least idleMs (default 15 min)
//   - the last known context is at least minTokens (default 80k; below that
//     compaction would barely beat the ~43-49k post-compaction floor)
//   - no compaction happened after the last interaction (so one idle window
//     compacts at most once; the summary message's time_created is the marker)
export function shouldIdleCompact({
  now,
  lastInterAt,
  lastCompactionAt,
  totalTokens,
  minTokens = 80000,
  idleMs = 15 * 60 * 1000,
} = {}) {
  if (!lastInterAt) return false;
  if (!Number.isFinite(now) || now - lastInterAt < idleMs) return false;
  if (!(totalTokens >= minTokens)) return false;
  if (lastCompactionAt && lastCompactionAt > lastInterAt) return false;
  return true;
}
