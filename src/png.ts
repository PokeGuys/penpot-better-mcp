import { crc32 } from 'node:zlib';
import { GatewayError } from './errors.js';

const signature = Buffer.from('89504e470d0a1a0a', 'hex');

export function invalidImage() {
  return new GatewayError('INVALID_IMAGE', 'The saved PNG is missing, invalid or does not match its recorded dimensions.');
}

// Check the original bytes without decoding pixels, allocating a bitmap or re-encoding.
export function checkPng(bytes: Buffer, width: number, height: number) {
  if (!bytes.subarray(0, 8).equals(signature)) throw invalidImage();
  let data = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end))
      throw invalidImage();
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (offset === 8) {
      if (type !== 'IHDR' || size !== 13 || bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height)
        throw invalidImage();
    } else if (type === 'IHDR') throw invalidImage();
    if (type === 'IDAT' && size > 0) data = true;
    offset = end + 4;
    if (type === 'IEND') {
      if (data && size === 0 && offset === bytes.length) return;
      throw invalidImage();
    }
  }
  throw invalidImage();
}
