/**
 * Ponder's `event.id` for a log: its checkpoint string, the key upstream
 * stores as `conditionalOrderGenerator.eventId` and clients (cow-sdk) page and
 * look orders up by. Zero-padded fields, concatenated:
 *
 *   blockTimestamp(10) chainId(16) blockNumber(16) transactionIndex(16)
 *   eventType(1, 5 = log) eventIndex(16, the log index)
 *
 * e.g. 1795043423 0000000000000001 0000000026445151 0000000000000208 5 0000000000000989
 */
export function ponderEventId(args: {
  blockTimestamp: number | bigint;
  chainId: number;
  blockNumber: number | bigint;
  transactionIndex: number;
  logIndex: number;
}): string {
  const pad = (v: number | bigint, width: number) => v.toString().padStart(width, "0");
  return (
    pad(args.blockTimestamp, 10) +
    pad(args.chainId, 16) +
    pad(args.blockNumber, 16) +
    pad(args.transactionIndex, 16) +
    "5" +
    pad(args.logIndex, 16)
  );
}
