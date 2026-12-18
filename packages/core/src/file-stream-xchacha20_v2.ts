import { 
  HomoEncError, 
  HomoEncErrorCode, 
  ErrorLevel,
  FileChunk,
  CONSTANTS_V3
} from './types-xchacha20_v3';
import { BufferPool } from './buffer-pool-xchacha20_v2';

/**
 * 从Blob获取ArrayBuffer的辅助函数
 * 兼容不支持arrayBuffer()方法的环境
 */
async function blobToArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (blob.arrayBuffer) {
    return await blob.arrayBuffer();
  } else {
    // 兼容性实现，使用FileReader
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(new Error('Failed to read blob'));
      reader.readAsArrayBuffer(blob);
    });
  }
}

/**
 * FileStream 类 - 提供对文件的流式读取和处理功能
 * 用于高效处理大文件，避免一次性加载整个文件到内存
 */
export class FileStream {
  private file: File;
  private chunkSize: number;
  private bufferPool: BufferPool;
  private position: number = 0;
  private isReadable: boolean = true;
  
  /**
   * 创建 FileStream 实例
   * @param file 要处理的文件
   * @param chunkSize 每次读取的块大小（字节）
   * @param bufferPool 用于分配内存的缓冲池
   */
  constructor(file: File, chunkSize: number = CONSTANTS_V3.STREAM_CHUNK_SIZE, bufferPool?: BufferPool) {
    this.file = file;
    this.chunkSize = chunkSize;
    this.bufferPool = bufferPool || new BufferPool(CONSTANTS_V3.DEFAULT_POOL_SIZE);
  }

  /**
   * 检查是否还有更多数据可读
   * @returns 如果还有更多数据可读则返回 true
   */
  public hasMoreData(): boolean {
    return this.isReadable && this.position < this.file.size;
  }

  /**
   * 获取文件的总大小
   * @returns 文件的总字节数
   */
  public getFileSize(): number {
    return this.file.size;
  }

  /**
   * 获取当前读取位置
   * @returns 当前字节位置
   */
  public getPosition(): number {
    return this.position;
  }

  /**
   * 重置流到文件开头
   */
  public reset(): void {
    this.position = 0;
    this.isReadable = true;
  }

  /**
   * 读取下一个数据块
   * @returns 包含读取数据的 FileChunk 对象的 Promise
   * @throws 如果读取操作失败，抛出 HomoEncError
   */
  public async readNextChunk(): Promise<FileChunk | null> {
    try {
      if (!this.isReadable || this.position >= this.file.size) {
        return null;
      }

      // 计算本次读取的结束位置
      const endPosition = Math.min(this.position + this.chunkSize, this.file.size);
      const chunkSize = endPosition - this.position;
      
      // 从缓冲池获取缓冲区
      const buffer = this.bufferPool.acquire(chunkSize);
      
      // 读取文件块
      const blob = this.file.slice(this.position, endPosition);
      const arrayBuffer = await blobToArrayBuffer(blob);
      
      // 验证原始数据有效性并直接复制
      const sourceData = new Uint8Array(arrayBuffer);
      
      // 验证源数据不为空
      const isSourceEmpty = sourceData.every(byte => byte === 0);
      
      if (isSourceEmpty && sourceData.length > 0) {
        console.warn('[WARN] 从文件读取的原始数据全为零');
      }
      
      // 直接复制数据到缓冲区
      buffer.set(sourceData);
      
      // 验证复制是否成功
      const isBufferEmpty = buffer.every(byte => byte === 0);
      const firstEqual = buffer.length > 0 && sourceData.length > 0 ? 
                         buffer[0] === sourceData[0] : false;
      
      
      if (isBufferEmpty && buffer.length > 0 && !isSourceEmpty) {
        console.error('[ERROR] 数据复制失败：源数据非零但缓冲区全零');
      }
      
      // 创建文件块
      const chunk: FileChunk = {
        chunkIndex: BigInt(Math.floor(this.position / this.chunkSize)),
        originalOffset: BigInt(this.position),
        data: buffer,
        isLastChunk: endPosition >= this.file.size
      };
      
      // 更新位置
      this.position = endPosition;
      
      // 最后检查 - 确保chunk.data包含有效数据
      
      return chunk;
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.STREAM_READ_ERROR,
        ErrorLevel.CRITICAL,
        '文件块读取失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  /**
   * 释放 FileChunk 占用的内存回到缓冲池
   * @param chunk 要释放的 FileChunk
   */
  public releaseChunk(chunk: FileChunk): void {
    if (chunk && chunk.data) {
      this.bufferPool.release(chunk.data);
    }
  }

  /**
   * 关闭流并释放资源
   */
  public close(): void {
    this.isReadable = false;
  }
}

/**
 * WriteStream 类 - 提供对文件的流式写入功能
 * 用于高效处理大文件的写入，避免一次性加载整个文件到内存
 */
export class WriteStream {
  private chunks: Uint8Array[] = [];
  private totalSize: number = 0;
  private _isClosed: boolean = false;
  
  /**
   * 创建 WriteStream 实例
   */
  constructor() {}
  
  /**
   * 写入数据块
   * @param chunk 要写入的数据块
   * @throws 如果流已关闭，抛出 HomoEncError
   */
  public write(chunk: Uint8Array): void {
    if (this._isClosed) {
      throw new HomoEncError(
        HomoEncErrorCode.STREAM_CLOSED,
        ErrorLevel.CRITICAL,
        '流已关闭，无法写入'
      );
    }
    
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.totalSize += chunk.length;
    }
  }
  
  /**
   * 获取当前已写入的总字节数
   * @returns 已写入的字节数
   */
  public getSize(): number {
    return this.totalSize;
  }
  
  /**
   * 关闭流并返回完整的数据
   * @returns 包含所有写入数据的 Uint8Array
   * @throws 如果流已关闭，抛出 HomoEncError
   */
  public close(): Uint8Array {
    if (this._isClosed) {
      throw new HomoEncError(
        HomoEncErrorCode.STREAM_CLOSED,
        ErrorLevel.CRITICAL,
        '流已关闭'
      );
    }
    
    this._isClosed = true;
    
    // 如果没有数据，返回空数组
    if (this.chunks.length === 0) {
      return new Uint8Array(0);
    }
    
    // 如果只有一个数据块，直接返回
    if (this.chunks.length === 1) {
      return this.chunks[0];
    }
    
    // 合并所有数据块
    const result = new Uint8Array(this.totalSize);
    let offset = 0;
    
    for (const chunk of this.chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    
    return result;
  }
  
  /**
   * 检查流是否已关闭
   * @returns 如果流已关闭则返回 true
   */
  public isClosed(): boolean {
    return this._isClosed;
  }
  
  /**
   * 将流内容转换为 Blob
   * @param type Blob 的 MIME 类型
   * @returns 包含流内容的 Blob
   */
  public toBlob(type: string = 'application/octet-stream'): Blob {
    const data = this._isClosed ? this.chunks : [this.close()];
    return new Blob(data, { type });
  }
  
  /**
   * 将流内容转换为 File
   * @param name 文件名
   * @param type 文件的 MIME 类型
   * @returns 包含流内容的 File
   */
  public toFile(name: string, type: string = 'application/octet-stream'): File {
    const data = this._isClosed ? this.chunks : [this.close()];
    return new File(data, name, { type });
  }
} 