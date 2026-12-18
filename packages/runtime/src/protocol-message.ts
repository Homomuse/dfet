/**
 * 协议消息工具
 * 用于解析和构建 v2.1.0 协议消息
 *
 * 与 Homomuse Sharer 的协议消息实现保持逐字节 wire 行为
 */

import { byteStream } from '@libp2p/utils';
import { fromString, toString } from 'uint8arrays';
import type { Stream } from '@libp2p/interface';

export interface Request {
  operation: string;
  version: string;
  headers: Record<string, string>;
  body: any;
}

export interface Response {
  status: string;
  version: string;
  headers: Record<string, string>;
  body: any;
}

/**
 * 解析请求消息
 */
export async function parseRequest(stream: Stream): Promise<Request> {
  const bs = byteStream(stream);
  const requestLine = await readLine(bs);
  const parts = requestLine.split(' ');

  if (parts[0] !== 'REQUEST' || parts.length < 3) {
    throw new Error(`Invalid request: ${requestLine}`);
  }

  const operation = parts[1];
  const version = parts[2];

  const headers: Record<string, string> = {};
  while (true) {
    const line = await readLine(bs);
    if (line === '') break;

    const colonIndex = line.indexOf(': ');
    if (colonIndex !== -1) {
        const key = line.substring(0, colonIndex);
        const value = line.substring(colonIndex + 2);
        headers[key] = value;
    }
  }

  let body: any = null;
  const contentLength = headers['Content-Length'];
  const chunkSize = headers['Chunk-Size'];

  if (chunkSize) {
    const size = parseInt(chunkSize);
    body = await readBytes(bs, size);
  } else if (contentLength) {
    const size = parseInt(contentLength);
    const data = await readBytes(bs, size);
    const text = toString(data);
    body = text ? JSON.parse(text) : {};
  } else {
    const remaining = await readAll(bs);
    if (remaining && remaining.length > 0) {
      const text = toString(remaining).trim();
      body = text ? JSON.parse(text) : {};
    } else {
      body = {};
    }
  }

  return { operation, version, headers, body };
}

/**
 * 构建响应消息
 */
export async function buildResponse(stream: Stream, { status, version, headers, body }: Partial<Response> & { status: string }) {
  const bs = byteStream(stream);
  let bodyData: Uint8Array | null = null;
  if (body) {
    if (body instanceof Uint8Array) {
      bodyData = body;
    } else if (typeof body === 'object') {
      const jsonStr = JSON.stringify(body);
      bodyData = fromString(jsonStr);
    }
  }

  await writeLine(bs, `${status} ${version || '2.1.0'}`);
  const allHeaders = { ...headers };
  if (bodyData && !allHeaders['Content-Length']) {
    allHeaders['Content-Length'] = bodyData.length.toString();
  }

  for (const [key, value] of Object.entries(allHeaders || {})) {
    await writeLine(bs, `${key}: ${value}`);
  }
  await writeLine(bs, '');
  if (bodyData) await bs.write(bodyData);
}

/**
 * 构建请求消息
 */
export async function buildRequest(stream: Stream, { operation, version, headers, body }: Partial<Request> & { operation: string }) {
  const bs = byteStream(stream);
  let bodyData: Uint8Array | null = null;
  if (body) {
    if (body instanceof Uint8Array) {
      bodyData = body;
    } else if (typeof body === 'object') {
      const jsonStr = JSON.stringify(body);
      bodyData = fromString(jsonStr);
    }
  }

  await writeLine(bs, `REQUEST ${operation} ${version || '2.1.0'}`);
  const allHeaders = { ...headers };
  if (bodyData && !allHeaders['Content-Length'] && !allHeaders['Chunk-Size']) {
    allHeaders['Content-Length'] = bodyData.length.toString();
  }

  for (const [key, value] of Object.entries(allHeaders || {})) {
    await writeLine(bs, `${key}: ${value}`);
  }
  await writeLine(bs, '');
  if (bodyData) await bs.write(bodyData);
}

/**
 * 解析响应消息
 */
export async function parseResponse(stream: Stream): Promise<Response> {
  const bs = byteStream(stream);
  const statusLine = await readLine(bs);
  const parts = statusLine.split(' ');

  if (parts.length < 2) throw new Error(`Invalid response: ${statusLine}`);

  const status = parts[0];
  const version = parts[1];

  const headers: Record<string, string> = {};
  while (true) {
    const line = await readLine(bs);
    if (line === '') break;
    const colonIndex = line.indexOf(': ');
    if (colonIndex !== -1) {
        headers[line.substring(0, colonIndex)] = line.substring(colonIndex + 2);
    }
  }

  let body: any = {};
  const contentLength = headers['Content-Length'];

  if (contentLength) {
    const size = parseInt(contentLength);
    if (size > 0) {
      const data = await readBytes(bs, size);
      const contentRange = headers['Content-Range'];
      if (contentRange) {
        body = data;
      } else {
        try {
          const text = toString(data);
          body = text ? JSON.parse(text) : {};
        } catch {
          body = data;
        }
      }
    }
  } else {
    const remaining = await readAll(bs);
    if (remaining && remaining.length > 0) {
        const text = toString(remaining).trim();
        body = text ? JSON.parse(text) : {};
    }
  }

  if (status === 'ERROR') {
    const errorCode = headers['Error-Code'] || 'UNKNOWN_ERROR';
    const errorMessage = headers['Error-Message'] || 'Unknown error';
    throw new Error(`[${errorCode}] ${errorMessage}`);
  }

  return { status, version, headers, body };
}

// Helpers
// 读侧精确读取（修复帧合并丢字节的潜伏 bug，2026-08-10）：
// @libp2p/utils v7 的 byteStream 无参 read() 会返回当前累计的整个读缓冲——
// 发送方连续多次 write 被合并投递时，旧实现只取所需部分、丢弃其后已读出字节，
// 导致后续帧被吃掉并永久挂起。改为 bs.read({bytes:n}) 精确读取，由 byteStream
// 内部等待并拼接，不受消息边界影响。
async function readLine(bs: any): Promise<string> {
  const bytes: number[] = [];
  while (true) {
    const chunk = await bs.read({ bytes: 1 });
    if (chunk == null) throw new Error('Stream ended while reading line');
    const byte = chunk.get(0);
    if (byte === 10) {
      return toString(new Uint8Array(bytes)).replace(/\r$/, '');
    }
    bytes.push(byte);
  }
}

async function writeLine(bs: any, text: string) {
  await bs.write(fromString(text + '\n'));
}

/** 精确读取 length 字节 */
async function readBytes(bs: any, length: number): Promise<Uint8Array> {
  const chunk = await bs.read({ bytes: length });
  if (chunk == null || chunk.length < length) {
    throw new Error('Stream ended unexpectedly');
  }
  return chunk.subarray();
}

async function readAll(bs: any): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  try {
    while (true) {
      const chunk = await Promise.race([
        bs.read(),
        new Promise<any>((_, reject) => setTimeout(() => reject(new Error('timeout')), 500))
      ]);
      const data = chunk.subarray();
      chunks.push(data);
      totalLength += data.length;
    }
  } catch (err) {}
  if (totalLength === 0) return null;
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

export function concat(arrays: Uint8Array[]): Uint8Array {
  const totalLength = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) { result.set(arr, offset); offset += arr.length; }
  return result;
}
