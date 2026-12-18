// 流式写入适配器 - 支持Electron和Web环境
import { HomoEncError, HomoEncErrorCode, ErrorLevel } from './types-xchacha20_v3';

export interface StreamWriter {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: any): Promise<void>;
}

export class ElectronStreamWriter implements StreamWriter {
  private writeStream: any;
  private filePath: string;

  constructor(filePath: string, estimatedSize?: number) {
    this.filePath = filePath;
    // 在Electron环境中使用Node.js fs
    if (typeof window !== 'undefined' && (window as any).electronAPI) {
      // 通过IPC调用主进程创建写入流
      this.initElectronStream(filePath, estimatedSize);
    } else {
      throw new Error('ElectronStreamWriter只能在Electron环境中使用');
    }
  }

  private async initElectronStream(filePath: string, estimatedSize?: number) {
    try {
      // 通过IPC请求主进程创建文件写入流
      this.writeStream = await (window as any).electronAPI.createWriteStream(filePath);
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.STREAM_CREATION_FAILED,
        ErrorLevel.CRITICAL,
        `创建Electron写入流失败: ${filePath}`,
        error instanceof Error ? error : undefined
      );
    }
  }

  async write(chunk: Uint8Array): Promise<void> {
    try {
      await (window as any).electronAPI.writeToStream(this.writeStream, chunk);
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.STREAM_WRITE_ERROR,
        ErrorLevel.CRITICAL,
        '写入数据块失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  async close(): Promise<void> {
    try {
      if (this.writeStream) {
        await (window as any).electronAPI.closeStream(this.writeStream);
        this.writeStream = null;
      }
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.STREAM_WRITE_ERROR,
        ErrorLevel.CRITICAL,
        '关闭写入流失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  async abort(reason?: any): Promise<void> {
    try {
      if (this.writeStream) {
        await (window as any).electronAPI.abortStream(this.writeStream);
        this.writeStream = null;
      }
    } catch (error) {
      console.error('[ERROR] 中止写入流失败:', error);
    }
  }
}

export const BROWSER_FILE_ASSETS = Object.freeze({
  mitm: Object.freeze({
    url: '/mitm.html',
    sha256: 'abc6c853b214aebc57d1abb5d384ce323483119daf813b0ec5f8289f46968e69'
  }),
  serviceWorker: Object.freeze({
    url: '/sw.js',
    sha256: '918198fbbd810b63fdedcdb52ef3e1a3b4dd4ae2a9409e2f89487cc93c3b89aa'
  })
});

export class WebStreamWriter implements StreamWriter {
  private writer: WritableStreamDefaultWriter | null = null;
  private stream: WritableStream | null = null;
  private initialization: Promise<void> | null = null;

  constructor(filename: string, estimatedSize?: number) {
    this.initialization = this.initWebStream(filename, estimatedSize);
  }

  private async initWebStream(filename: string, estimatedSize?: number) {
    const { fetchVerifiedAsset } = await import('./asset-integrity.js');
    try {
      let streamSaver: any;
      try {
        streamSaver = await import('streamsaver');
      } catch (error) {
        throw new HomoEncError(
          HomoEncErrorCode.STREAM_CREATION_FAILED,
          ErrorLevel.CRITICAL,
          'OPTIONAL browser-file 的 streamsaver 加载失败',
          error instanceof Error ? error : undefined
        );
      }

      if (!streamSaver.default) {
        throw new HomoEncError(
          HomoEncErrorCode.STREAM_CREATION_FAILED,
          ErrorLevel.CRITICAL,
          'OPTIONAL browser-file 的 streamsaver 默认导出缺失'
        );
      }

      await Promise.all([
        fetchVerifiedAsset({
          url: BROWSER_FILE_ASSETS.mitm.url,
          expectedSha256: BROWSER_FILE_ASSETS.mitm.sha256
        }),
        fetchVerifiedAsset({
          url: BROWSER_FILE_ASSETS.serviceWorker.url,
          expectedSha256: BROWSER_FILE_ASSETS.serviceWorker.sha256
        })
      ]);

      streamSaver.default.mitm = BROWSER_FILE_ASSETS.mitm.url;
      this.stream = streamSaver.default.createWriteStream(filename, { size: estimatedSize });
      if (!this.stream) {
        throw new HomoEncError(
          HomoEncErrorCode.STREAM_CREATION_FAILED,
          ErrorLevel.CRITICAL,
          'OPTIONAL browser-file 未能创建写入流'
        );
      }
      this.writer = this.stream.getWriter();
    } catch (error) {
      if (error instanceof HomoEncError) throw error;
      throw new HomoEncError(
        HomoEncErrorCode.STREAM_CREATION_FAILED,
        ErrorLevel.CRITICAL,
        `创建Web写入流失败: ${filename}`,
        error instanceof Error ? error : undefined
      );
    }
  }

  private async ready(): Promise<void> {
    if (this.initialization) {
      await this.initialization;
      this.initialization = null;
    }
    if (!this.writer) {
      throw new HomoEncError(
        HomoEncErrorCode.STREAM_WRITE_ERROR,
        ErrorLevel.CRITICAL,
        '写入器未初始化'
      );
    }
  }

  async write(chunk: Uint8Array): Promise<void> {
    await this.ready();
    try {
      await this.writer!.write(chunk);
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.STREAM_WRITE_ERROR,
        ErrorLevel.CRITICAL,
        '写入数据块失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  async close(): Promise<void> {
    await this.ready();
    try {
      await this.writer!.close();
      this.writer = null;
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.STREAM_WRITE_ERROR,
        ErrorLevel.CRITICAL,
        '关闭写入流失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  async abort(reason?: any): Promise<void> {
    try {
      await this.ready();
      await this.writer!.abort(reason);
      this.writer = null;
    } catch (error) {
      console.error('[ERROR] 中止写入流失败:', error);
    }
  }
}

// 工厂函数：根据环境自动选择合适的写入器
export function createStreamWriter(filename: string, estimatedSize?: number): StreamWriter {
  // 检测Electron环境
  if (typeof window !== 'undefined' && (window as any).electronAPI) {
    return new ElectronStreamWriter(filename, estimatedSize);
  }
  
  // 检测Web环境
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    return new WebStreamWriter(filename, estimatedSize);
  }
  
  // Node.js环境（服务端）
  throw new Error('当前环境不支持流式写入');
} 