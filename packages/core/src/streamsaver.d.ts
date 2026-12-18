// 可选的streamsaver类型声明
declare module 'streamsaver' {
  interface StreamSaverOptions {
    size?: number;
  }

  interface StreamSaver {
    mitm: string;
    createWriteStream(filename: string, options?: StreamSaverOptions): WritableStream;
  }

  const streamSaver: StreamSaver;
  export default streamSaver;
} 