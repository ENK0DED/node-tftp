import { expect, test } from 'bun:test';
import { setImmediate } from 'node:timers/promises';

import { createReader } from '../../src/protocol/reader.js';
import { Request } from '../../src/protocol/request.js';
import { createWriter } from '../../src/protocol/writer.js';

const stats = {
  blockSize: 1468,
  localAddress: '127.0.0.1',
  localPort: 69,
  remoteAddress: '127.0.0.1',
  remotePort: 12345,
  retries: 1,
  size: 2770,
  timeout: 1,
  userExtensions: {},
  windowSize: 4,
};

class Writer extends createWriter(Request) {
  sent: number[] = [];
  override sendBlock(block: number) {
    this.sent.push(block);
  }
  override closeSocket(error?: Error) {
    this.closed = true;
    if (error) this.handleError(error);
  }
}

class Reader extends createReader(Request) {
  ack = 0;
  override sendAck(block: number) {
    this.ack = block;
  }
  override closeSocket() {
    this.closed = true;
    this.handleClose();
  }
}

test('partial and duplicate ACKs leave the short final block outstanding', async () => {
  const writer = new Writer('', 0, 1, 1000);
  writer.setTransferSize(stats.size);
  writer.handleReady(stats, 0);
  const sent = writer.send(Buffer.alloc(stats.size));
  await setImmediate();
  writer.handleAck({ block: 1 });
  writer.handleAck({ block: 1 });
  writer.handleAck({ block: 3 });
  await setImmediate();
  expect(writer.closed).toBeFalse();
  expect(writer.sent).toEqual([1, 2, 2]);
  writer.handleAck({ block: 2 });
  await sent;
  expect(writer.closed).toBeTrue();
});

test('a lost final ACK retries only outstanding data before failing', async () => {
  const writer = new Writer('', 0, 1, 25);
  writer.setTransferSize(stats.size);
  writer.handleReady(stats, 0);
  const sent = writer.send(Buffer.alloc(stats.size));
  await setImmediate();
  writer.handleAck({ block: 1 });
  await expect(sent).rejects.toThrow();
  expect(writer.sent).toEqual([1, 2, 2, 2]);
});

for (const rollover of [0, 1]) {
  for (const finalLength of [0, 1]) {
    test(`ACK a ${finalLength}-byte last block at rollover to ${rollover}`, () => {
      const reader = new Reader('', 0, 1, 1000);
      const full = Buffer.alloc(stats.blockSize);
      const size = 65535 * full.length + finalLength;
      let received = 0;
      reader.onData = (chunk) => {
        received += chunk.length;
      };
      reader.handleReady({ ...stats, size }, rollover);
      try {
        for (let block = 1; block <= 65535; block += 1) reader.handleData({ block, data: full });
        reader.handleData({ block: rollover, data: Buffer.alloc(finalLength) });
        expect(reader.closed).toBeTrue();
        expect(received).toBe(size);
        expect(reader.ack).toBe(rollover);
      } finally {
        reader.readerTimer.reset();
      }
    });
  }
}
