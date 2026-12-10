import { CalibrationError, check, index } from './rules.js';

export const REQUEST_SIZE = 22;
export const PAYLOAD_MIN = 4;
export const PAYLOAD_MAX = 32;
export const HEADER_SIZE = 8;
const TRAILER_SIZE = 4;
export const FRAME_MAX = HEADER_SIZE + PAYLOAD_MAX + TRAILER_SIZE;
export const CHANNELS = ['level', 'temperature', 'conductance'];

function checksum(bytes) {
  let hash = 2166136261;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
  return hash >>> 0;
}

export function request(sequence, settings) {
  index(sequence, 1, 65535, 'sequence');
  const bytes = Buffer.alloc(REQUEST_SIZE);
  bytes[0] = 0x46;
  bytes[1] = 0x51;
  bytes[2] = 1;
  bytes.writeUInt16LE(sequence, 4);
  let offset = 6;
  for (const name of CHANNELS) {
    bytes.writeInt32LE(index(settings[name], -1000000, 1000000, name), offset);
    offset += 4;
  }
  bytes.writeUInt32LE(checksum(bytes.subarray(0, offset)), offset);
  return bytes;
}

function header(bytes) {
  check(bytes[0] === 0x46 && bytes[1] === 0x52 && bytes[2] === 1,
    'WIRE_HEADER', 'response magic or version does not match');
  check(bytes[3] === 0, 'WIRE_STATUS', `instrument returned status ${bytes[3]}`);
  const size = bytes.readUInt16LE(6);
  check(size >= PAYLOAD_MIN && size <= PAYLOAD_MAX, 'WIRE_HEADER', `invalid payload size ${size}`);
  return { size, length: HEADER_SIZE + size + TRAILER_SIZE, seq: bytes.readUInt16LE(4) };
}

export function readFrame(bytes) {
  check(bytes.length >= HEADER_SIZE, 'WIRE_TRUNCATED', 'incomplete response header');
  const { size, length, seq } = header(bytes);
  check(seq > 0, 'WIRE_SEQUENCE', 'sequence zero is reserved');
  check(bytes.length === length, 'WIRE_TRUNCATED', 'frame byte count disagrees with the header');
  const end = HEADER_SIZE + size;
  check(checksum(bytes.subarray(0, end)) === bytes.readUInt32LE(end),
    'WIRE_CHECKSUM', `response ${seq} failed its transport checksum`);
  return { seq, payload: bytes.subarray(HEADER_SIZE, end), bytes };
}

export function response(sequence, payload, status = 0) {
  index(sequence, 1, 65535, 'sequence');
  index(payload.length, PAYLOAD_MIN, PAYLOAD_MAX, 'response payload length');
  index(status, 0, 255, 'response status');
  const length = HEADER_SIZE + payload.length;
  const bytes = Buffer.alloc(length + TRAILER_SIZE);
  bytes[0] = 0x46;
  bytes[1] = 0x52;
  bytes[2] = 1;
  bytes[3] = status;
  bytes.writeUInt16LE(sequence, 4);
  bytes.writeUInt16LE(payload.length, 6);
  payload.copy(bytes, HEADER_SIZE);
  bytes.writeUInt32LE(checksum(bytes.subarray(0, length)), length);
  return bytes;
}

export class ResponseStream {
  #work = Buffer.alloc(FRAME_MAX);
  #length = 0;
  #needed = HEADER_SIZE;
  #failed = false;

  push(chunk) {
    check(!this.#failed, 'WIRE_STREAM', 'cannot resume a failed response stream');
    const frames = [];
    let offset = 0;
    try {
      while (offset < chunk.length) {
        const take = Math.min(this.#needed - this.#length, chunk.length - offset);
        chunk.copy(this.#work, this.#length, offset, offset + take);
        offset += take;
        this.#length += take;
        if (this.#length !== this.#needed) continue;
        if (this.#needed === HEADER_SIZE) {
          this.#needed = header(this.#work).length;
        } else {
          frames.push(readFrame(Buffer.from(this.#work.subarray(0, this.#length))));
          this.#length = 0;
          this.#needed = HEADER_SIZE;
        }
      }
      return frames;
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }

  finish() {
    if (this.#failed || this.#length) {
      this.#failed = true;
      throw new CalibrationError('WIRE_TRUNCATED', 'instrument ended with an unfinished response');
    }
  }
}
