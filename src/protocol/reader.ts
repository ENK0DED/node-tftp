import type { DataPacket, TransferStats } from '../../types/index.js';
import { BLOCK_ROLLOVER, DEFAULT_BLOCK_SIZE, DEFAULT_WINDOW_SIZE, MAX_BLOCK } from './constants.js';
import type { Request } from './request.js';

// oxlint-disable-next-line typescript/no-explicit-any
type RequestBase = abstract new (...args: any[]) => Request;
type IncomingDataGuard = { rejectIncomingData?: (data: Buffer) => unknown };

/**
 * Mixin that turns any `Request` subclass (`ClientRequest` for the client side,
 * `IncomingRequest` for the server side) into a TFTP _reader_: the half of the
 * protocol that consumes incoming `DATA` packets and dispatches `ACK`s.
 *
 * Implemented as a class-factory rather than a separate class plus runtime
 * `Object.defineProperties` mixin so that:
 *
 *   - the result is a real subclass of the chosen `Base`, with a single
 *     prototype chain — no method shadowing, no `declare` stubs;
 *   - TypeScript can infer all method signatures naturally from the base
 *     class without needing a hand-maintained `interface` merge;
 *   - construction uses the native derived-class default constructor: a
 *     subclass like `ServerReader extends createReader(IncomingRequest)` just
 *     calls `super(args)` and the args flow through to the original
 *     constructor as usual.
 *
 * Access modifiers are omitted because TypeScript cannot represent
 * private/protected members of anonymous classes in declaration files (TS4094).
 */
export const createReader = <TBase extends RequestBase>(Base: TBase) => {
  abstract class Reader extends Base {
    blockSize = DEFAULT_BLOCK_SIZE;
    windowSize = DEFAULT_WINDOW_SIZE;
    rollover = 0;
    nextBlock = 1;
    lastDelivered = 0;
    unacknowledged = 0;
    windowBlocks = new Map<number, Buffer>();
    noMoreData = false;
    readerTimer = this.createRetransmitter();

    // A timeout acknowledges only the contiguous prefix. Keep out-of-order
    // packets buffered so their retransmissions are never counted twice.
    retransmitHandler = () => {
      this.unacknowledged = 0;
      this.sendAck(this.lastDelivered);
    };

    // oxlint-disable class-methods-use-this, no-empty-function
    onAbort: () => void = () => {};
    onClose: () => void = () => {};
    onData: (data: Buffer) => void = () => {};
    onError: (error: Error) => void = () => {};
    onStats: (stats: TransferStats) => void = () => {};
    // oxlint-enable class-methods-use-this, no-empty-function

    handleClose() {
      this.readerTimer.reset();
      this.onClose();
    }

    handleAbort() {
      this.readerTimer.reset();
      this.onAbort();
    }

    handleError(error: Error) {
      this.readerTimer.reset();
      this.onError(error);
    }

    handleReady(stats: TransferStats, rollover: number) {
      this.windowSize = stats.windowSize;
      this.blockSize = stats.blockSize;
      this.rollover = rollover;
      this.readerTimer.start(this.retransmitHandler);
      this.onStats(stats);
    }

    handleData(message: DataPacket) {
      const { block } = message;
      if (this.noMoreData || block < this.rollover || this.windowBlocks.has(block)) {
        return;
      }

      // Block numbers wrap to either 0 or 1, as negotiated in the OACK.
      const modulus = BLOCK_ROLLOVER - this.rollover;
      const offset = (block - this.nextBlock + modulus) % modulus;
      if (offset >= this.windowSize - this.unacknowledged) {
        return;
      }

      const incomingDataError = (this as Request & IncomingDataGuard).rejectIncomingData?.(message.data);

      if (incomingDataError !== undefined) {
        this.sendErrorAndClose(incomingDataError);
        return;
      }

      this.windowBlocks.set(block, message.data);
      while (true) {
        const data = this.windowBlocks.get(this.nextBlock);
        if (!data) {
          return;
        }

        this.windowBlocks.delete(this.nextBlock);
        this.lastDelivered = this.nextBlock;
        this.nextBlock = this.nextBlock === MAX_BLOCK ? this.rollover : this.nextBlock + 1;
        this.unacknowledged += 1;
        if (data.length) {
          this.onData(data);
        }

        this.noMoreData = data.length < this.blockSize;
        if (this.noMoreData || this.unacknowledged === this.windowSize) {
          this.readerTimer.reset();
          this.unacknowledged = 0;
          this.sendAck(this.lastDelivered);
          if (this.noMoreData) {
            this.closeSocket();
          } else {
            this.readerTimer.start(this.retransmitHandler);
          }
          return;
        }
      }
    }
  }

  return Reader;
};

export type ReaderClass<TBase extends RequestBase> = ReturnType<typeof createReader<TBase>>;
export type ReaderInstance<TBase extends RequestBase> = InstanceType<ReaderClass<TBase>>;
