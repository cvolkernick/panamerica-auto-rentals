/** Freeze Date so todayEastern() stays on one Eastern calendar day. Call the returned function to restore. */
export function freezeClock(iso: string): () => void {
  const RealDate = Date;
  const frozen = new RealDate(iso).getTime();
  class FrozenDate extends RealDate {
    constructor(...args: [] | [string | number | Date]) {
      if (args.length === 0) super(frozen);
      else super(args[0]);
    }
    static now(): number {
      return frozen;
    }
  }
  globalThis.Date = FrozenDate as DateConstructor;
  return () => {
    globalThis.Date = RealDate;
  };
}
