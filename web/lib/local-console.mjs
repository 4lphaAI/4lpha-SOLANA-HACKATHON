import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';

export function consoleLine(raw) {
  const line = stripVTControlCharacters(raw).trim();
  if (!line) return '';
  if (line.startsWith('{')) {
    try {
      const e = JSON.parse(line);
      return [e.t, e.level, e.event, e.method, e.path?.split('?')[0], e.status, e.code]
        .filter((v) => typeof v === 'string' || typeof v === 'number')
        .join(' ');
    } catch {
      return '';
    }
  }
  return line
    .replace(/https?:\/\/[^\s]+/gi, '[URL]')
    .replace(/(\/[\w./%-]*)\?[^\s]*/g, '$1')
    .replace(/((?:authorization|cookie|secret|api[_-]?key|password|token)\s*[:=]\s*).*/gi, '$1[redacted]')
    .replace(/\b(?:Bearer\s+\S+|[A-Za-z0-9+/_=-]{64,})/gi, '[redacted]')
    .slice(0, 500);
}

/** Follow both persistent services in the foreground. Release file handles between reads on Windows. */
export async function localLogCursors(directory, write = console.log) {
  return Promise.all(
    ['web', 'plane'].map(async (name) => {
      const path = join(directory, name + '.log');
      let handle,
        offset = 0;
      try {
        handle = await open(path, 'r');
        const { size } = await handle.stat(),
          length = Math.min(size, 8192);
        const chunk = Buffer.alloc(length);
        await handle.read(chunk, 0, length, size - length);
        const lines = chunk.toString('utf8').split(/\r?\n/);
        if (length < size) lines.shift();
        for (const line of lines.filter(Boolean).slice(-4)) {
          const safe = consoleLine(line);
          if (safe) write('[' + name + '] ' + safe);
        }
        offset = size;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      } finally {
        await handle?.close();
      }
      return { name, path, offset, partial: '', decoder: new StringDecoder('utf8') };
    }),
  );
}

export async function followLocalLogs(directory, signal, write = console.log) {
  const files = await localLogCursors(directory, write);
  write('Live web and backend logs. Press Ctrl+C to close this console. The server stays running.');
  while (!signal.aborted) {
    for (const file of files) {
      let handle;
      try {
        handle = await open(file.path, 'r');
        const { size } = await handle.stat();
        if (size < file.offset) {
          file.offset = 0;
          file.partial = '';
          file.decoder = new StringDecoder('utf8');
        }
        if (size === file.offset) continue;
        const chunk = Buffer.alloc(Math.min(65536, size - file.offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, file.offset);
        file.offset += bytesRead;
        const lines = (file.partial + file.decoder.write(chunk.subarray(0, bytesRead))).split(/\r?\n/);
        file.partial = lines.pop().slice(-16384);
        for (const line of lines) {
          const safe = consoleLine(line);
          if (safe) write('[' + file.name + '] ' + safe);
        }
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      } finally {
        await handle?.close();
      }
    }
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
