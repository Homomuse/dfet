import { 
  HomoEncError, 
  HomoEncErrorCode, 
  ErrorLevel,
  EncryptedChunk,
  FileChunk,
  EncryptionProgress,
  HomoEncFileHeader,
  CONSTANTS,
  CONSTANTS_V3
} from './types-xchacha20_v3';
import { HomoEncCore } from './core-xchacha20_v3';
import { HomoEncDEK } from './dek-xchacha20_v2';
import { HomoEncHeader } from './header-xchacha20_v3';
import { BufferPool } from './buffer-pool-xchacha20_v2';
import { WorkerManager } from './worker-manager-xchacha20_v3';
import { FileStream /* WriteStream is removed */ } from './file-stream-xchacha20_v2';
import { BlobURLRegistry } from './blob-registry-xchacha20_v2';
import { HmacStreamService } from './hmac-stream-service-xchacha20_v3';
import { createStreamWriter, StreamWriter } from './stream-writer';
import {
  serializeEncryptedChunk as serializeChunk,
  deserializeEncryptedChunk as deserializeChunk
} from './encrypted-chunk-codec';

export class HomoEncFile {
  private lastProgressUpdate: number = 0;
  private bufferPool: BufferPool;
  private workerManager: WorkerManager;
  private blobRegistry: BlobURLRegistry;
  private hmacStreamService: HmacStreamService;
  // Removed DEFAULT_HEADER_SIZE, use CONSTANTS_V3.V3_HEADER_SIZE

  constructor(
    private core: HomoEncCore, // Assume core has initialized sodium
    private dek: HomoEncDEK,
    private header: HomoEncHeader,
    bufferPool: BufferPool,
    workerManager: WorkerManager,
    blobRegistry: BlobURLRegistry,
    hmacStreamService: HmacStreamService
  ) {
    this.core = core; // Keep core if needed for other methods (e.g., constantTimeEqual)
    this.dek = dek;
    this.header = header;
    this.bufferPool = bufferPool; // Use passed instance
    this.blobRegistry = blobRegistry;
    this.workerManager = workerManager;
    this.hmacStreamService = hmacStreamService; // Use passed instance

    // --- REMOVED HmacStreamService CREATION LOGIC --- 
    // if (!this.core['sodium']) { 
    //     throw new Error("HomoEncCore provided to HomoEncFile does not seem to contain an initialized sodium instance needed for HmacStreamService.");
    // }
    // this.hmacStreamService = new HmacStreamService(this.core['sodium']);
    // --- END REMOVED --- 
  }

  /**
   * 初始化组件
   */
  public async initialize(): Promise<void> {
    await this.core.initialize();
    await this.workerManager.initialize(CONSTANTS_V3.WORKER_POOL_SIZE);
  }

  /**
   * 加密文件 (流式)
   * @param file 要加密的文件
   * @param homoKey 同态密钥
   * @param onProgress 进度回调函数
   * @returns Promise<void> indicating completion, file is saved via StreamSaver
   */
  public async encryptFile(
    file: File,
    homoKey: string,
    onProgress?: (progress: EncryptionProgress) => void
  ): Promise<void> { // Returns void as file is saved via StreamSaver
    
    let writer: StreamWriter | null = null; // 流式写入器
    let hmacState: any = null; // Streaming HMAC state
    let dekForHmac: Uint8Array | null = null; // Store DEK for final HMAC

    try {
      this.validateInput(file, homoKey);
      await this.initialize();
      
      // 创建文件流
      const fileStream = new FileStream(file, CONSTANTS_V3.STREAM_CHUNK_SIZE, this.bufferPool);
      
      // 生成并加密DEK
      const dek = await this.dek.generateDEK();
      dekForHmac = dek; // Keep a reference for HMAC
      const encryptedDEK = await this.dek.encryptDEK(dek, homoKey);

      // --- Start Streaming HMAC ---      
      hmacState = this.hmacStreamService.hmacStreamInit(dek);

      // --- Estimate encrypted size & Prepare Header ---      
      // Rough estimation: original size + overhead per chunk + header + final hmac
      const numChunks = Math.ceil(file.size / CONSTANTS.CHUNK_SIZE);
      const chunkOverhead = CONSTANTS_V3.CHUNK_METADATA_SIZE + CONSTANTS.NONCE_SIZE + CONSTANTS.TAG_SIZE - CONSTANTS.CHUNK_SIZE;
      // encryptedContentLength = fileSize + numChunks * (metadata + nonce + tag - chunkData)
      // This calculation is complex as the last chunk differs.
      // Let's calculate precisely.
      let calculatedEncryptedContentLength = BigInt(0);
      let tempOffset = BigInt(0);
      while(tempOffset < BigInt(file.size)){
          const originalChunkSize = BigInt(Math.min(CONSTANTS.CHUNK_SIZE, file.size - Number(tempOffset)));
          const ciphertextLength = Number(originalChunkSize) + CONSTANTS_V3.TAG_SIZE;
          calculatedEncryptedContentLength += BigInt(CONSTANTS_V3.CHUNK_METADATA_SIZE + CONSTANTS.NONCE_SIZE + ciphertextLength);
          tempOffset += originalChunkSize;
      }
      const encryptedContentLengthBigInt = calculatedEncryptedContentLength;

      const estimatedTotalSize = CONSTANTS_V3.V3_HEADER_SIZE + Number(encryptedContentLengthBigInt) + CONSTANTS_V3.HMAC_SIZE;

      // --- 创建流式写入器 ---      
      const outputFilename = `${file.name}.homoenc1763`;
      writer = createStreamWriter(outputFilename, estimatedTotalSize);

      // 创建文件头 (包含加密内容长度, 不含有效 HMAC)
      const header: HomoEncFileHeader = {
        magic: CONSTANTS.MAGIC_BYTES,
        formatVersion: CONSTANTS_V3.FORMAT_VERSION, 
        originalSize: BigInt(file.size),
        encryptedContentLength: encryptedContentLengthBigInt,
        dekHeader: encryptedDEK,
        // No fileHmac field
      };
      
      // 序列化文件头
      const headerBlob = await this.header.serializeHeader(header);
      
      // 写入文件头
      await writer.write(headerBlob);
      
      // 初始进度
      this.updateProgress(0, file.size, onProgress);
      
      // --- REVISED QUEUE AND WRITE LOGIC ---
      let processedBytes = 0;
      // --- REVISED QUEUE AND WRITE LOGIC ---
      let chunkProcessingOrder = 0; // Tracks the next chunk index to write
      const chunkQueue: { order: number; serializedChunk: Uint8Array }[] = [];
      let allChunksProcessed = false; // Flag when the input file reading is done
      let writeLoopActive = false; // Flag to ensure only one write loop runs
      let writeLoopError: Error | null = null; // To capture errors from the write loop

      // Function to continuously write chunks when possible
      const startWriteLoop = async () => {
          if (writeLoopActive) return; // Prevent multiple loops
          writeLoopActive = true;

          try {
              while (true) {
                  chunkQueue.sort((a, b) => a.order - b.order); // Keep sorted

                  if (chunkQueue.length > 0 && chunkQueue[0].order === chunkProcessingOrder) {
                      // We have the next chunk in order
                      const item = chunkQueue.shift();
                      if (item && writer) {
                          try {
                              await writer.write(item.serializedChunk);
                              chunkProcessingOrder++; // Increment after successful write
                              // Update progress based on original bytes processed (more accurate location)
                              // Note: This assumes chunk.data was available here, which it isn't.
                              // Progress updated inside the .then() below is better.
                          } catch (writeError) {
                              if (writer) await writer.abort(writeError).catch(abortErr => console.error('[ERROR] 写入器中止失败（错误处理中）:', abortErr)); // Abort stream on error
                              throw new HomoEncError(HomoEncErrorCode.STREAM_WRITE_ERROR, ErrorLevel.CRITICAL, "写入加密块失败 (loop)", writeError instanceof Error ? writeError : undefined);
                          }
                      } else if (!writer) {
                          throw new HomoEncError(HomoEncErrorCode.STREAM_WRITE_ERROR, ErrorLevel.CRITICAL, "Writer became null during write loop.");
                      } else {
                          // This case means chunkQueue[0] existed but shift() returned nothing? Should not happen.
                          break;
                      }
                      // Loop continues immediately to check if the *next* chunk is available
                  } else if (allChunksProcessed && chunkQueue.length === 0) {
                      // All input processed and queue is empty, we are done
                      break; // Exit the loop normally
                  } else {
                      // Next chunk not available, or queue empty but input not finished
                      // Wait briefly before checking again
                      await new Promise(resolve => setTimeout(resolve, 0));
                  }
              }
          } catch (error) {
              writeLoopError = error instanceof Error ? error : new Error(String(error)); // Store error to be checked later
              // Error should have already aborted the writer if possible
              // Do not rethrow here, let the main flow check writeLoopError
          } finally {
              writeLoopActive = false;
          }
      };
      // --- END REVISED QUEUE AND WRITE LOGIC ---

      // Start the write loop in the background
      const writeLoopPromise = startWriteLoop();
      const encryptionPromises: Promise<void>[] = [];
      
      while (fileStream.hasMoreData()) {
        const chunk = await fileStream.readNextChunk();
        if (!chunk) break;
        
        // --- Update Streaming HMAC ---
        this.hmacStreamService.hmacStreamUpdate(hmacState, chunk.data);

        // --- Send chunk to worker ---
        const currentOrder = Number(chunk.chunkIndex); // Use chunkIndex for order
        // Keep track of original chunk size for progress reporting
        const originalChunkSize = chunk.data.length;

        const encryptionPromise = this.workerManager.encryptChunk(chunk, dek)
          .then(encryptedChunk => {
            try {
            const serializedChunk = HomoEncFile.serializeEncryptedChunk(encryptedChunk);
              // Add to queue - the write loop will pick it up
              chunkQueue.push({ order: currentOrder, serializedChunk });
              // NO need to call writeQueuedChunks here

              // 更新进度 (based on original data processed)
              processedBytes += originalChunkSize; // Use stored size
            this.updateProgress(processedBytes, file.size, onProgress);
            
              // 释放 Worker 返回的加密块资源 (nonce, ciphertext)
            this.core.releaseEncryptedChunk(encryptedChunk);
              // 释放原始块数据
              fileStream.releaseChunk(chunk);
            } catch (serializeError) {
              throw serializeError; // Propagate error to Promise.all
            }
          })
          .catch(chunkError => {
            fileStream.releaseChunk(chunk); // Ensure release on error too
            throw chunkError; // Propagate error to Promise.all
          });
        
        encryptionPromises.push(encryptionPromise);
      }

      // --- Wait for all encryptions ---      
      // Wrap Promise.all in a try/catch to handle encryption errors before signaling completion
      try {
          await Promise.all(encryptionPromises);
      } catch(encryptionError) {
          // Signal that processing is "done" (with errors) so the write loop might terminate if queue empties
          allChunksProcessed = true; 
          // Abort the writer if an encryption error occurred
          if (writer) {
              await writer.abort(encryptionError instanceof Error ? encryptionError : new Error(String(encryptionError))).catch(abortErr => console.error('[ERROR] 写入器中止失败（加密错误处理中）:', abortErr));
              writer = null; // Prevent further use
          }
          throw encryptionError; // Rethrow the encryption error
      }
      
      // Signal that all input chunks have been processed and potentially added to the queue
      allChunksProcessed = true;

      // --- Wait for the write loop to finish ---      
      await writeLoopPromise; // Wait for the background loop to finish processing the queue
      
      // --- Check for errors from the write loop ---      
      if (writeLoopError) {
          // Writer should already be aborted within the loop's error handling
          throw writeLoopError; // Throw the error captured from the loop
      }
      
      // If we reach here, all chunks should have been written successfully
      
      // --- Finalize HMAC and Write it ---      
      const finalHmac = this.hmacStreamService.hmacStreamFinal(hmacState);
      hmacState = null; // Clear state
      
      if (writer) {
        await writer.write(finalHmac);
      } else {
        // This case should ideally not happen if initialization was successful
        throw new HomoEncError(HomoEncErrorCode.OPERATION_FAILED, ErrorLevel.CRITICAL, "Writer unavailable for final HMAC.");
      }
      
      // --- Close StreamSaver ---      
      await writer.close();
      writer = null;
      
      // 确保最终进度为100%
      this.updateProgress(file.size, file.size, onProgress);
      
    } catch (error) {
      // Abort StreamSaver stream if it exists and an error occurred
      if (writer) {
          await writer.abort(error instanceof Error ? error : new Error(String(error))).catch(abortErr => console.error('[ERROR] 写入器中止失败:', abortErr));
          writer = null;
      }
      // Rethrow as HomoEncError
      if (error instanceof HomoEncError) {
          throw error;
      } else {
      throw new HomoEncError(
        HomoEncErrorCode.FILE_ENCRYPTION_FAILED,
        ErrorLevel.CRITICAL,
            '文件加密失败 (流式)',
        error instanceof Error ? error : undefined
      );
      }
    } finally {
      // --- Cleanup ---      
      if (dekForHmac) {
          this.core.secureZero(dekForHmac); // Securely clear the DEK copy
      }
      // Ensure worker manager is terminated if needed (depends on lifecycle management)
      // this.dispose(); // Or similar cleanup method call if applicable here
    }
  }

  /**
   * 解密文件 (流式)
   * @param encryptedFile 要解密的加密文件
   * @param homoKey 同态密钥
   * @param onProgress 进度回调函数
   * @returns Promise<void> indicating completion or failure, file is saved via StreamSaver
   */
  public async decryptFile(
    encryptedFile: File,
    homoKey: string,
    onProgress?: (progress: EncryptionProgress) => void
  ): Promise<void> { // Returns void as file is saved via StreamSaver

    let writer: StreamWriter | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let hmacState: any = null; // For decrypted content verification
    let dekForHmac: Uint8Array | null = null; // Store DEK for HMAC
    let aborted = false; // Flag to prevent closing stream after abort

    try {
      this.validateInput(encryptedFile, homoKey);
      await this.initialize(); // Ensure core and workers are ready

      // --- 1. Read and Parse Header ---     
      const fileStream = encryptedFile.stream();
      reader = fileStream.getReader();
      
      // Use V3_HEADER_SIZE which is correctly calculated
      const headerSize = CONSTANTS_V3.V3_HEADER_SIZE; 
      const headerBuffer = new Uint8Array(headerSize);
      let headerBytesRead = 0;
      let firstChunkData: Uint8Array | undefined = undefined; // To store data read after the header

      while(headerBytesRead < headerSize) {
          const { value, done } = await reader.read();
          if (done) throw new HomoEncError(HomoEncErrorCode.INVALID_FILE_FORMAT, ErrorLevel.CRITICAL, "文件过短，无法读取完整文件头");
          if (!value) continue; // Should not happen based on spec, but safer

          const bytesToCopy = Math.min(value.length, headerSize - headerBytesRead);
          headerBuffer.set(value.slice(0, bytesToCopy), headerBytesRead);
          headerBytesRead += bytesToCopy;
          
          // Store leftover data from the first read that included the header end
          if (value.length > bytesToCopy) {
               firstChunkData = value.slice(bytesToCopy);
          }
      }
      
      const fileHeader = await this.header.deserializeHeader(headerBuffer);

      // --- 2. Initialize Decryption, HMAC, StreamSaver ---     
      dekForHmac = await this.dek.decryptDEK(fileHeader.dekHeader, homoKey);
      hmacState = this.hmacStreamService.hmacStreamInit(dekForHmac);

      const originalSize = Number(fileHeader.originalSize);
      const encryptedContentLength = Number(fileHeader.encryptedContentLength);
      const outputFilename = encryptedFile.name.replace(/\.homoenc1763$/, '');
      writer = createStreamWriter(outputFilename, originalSize);

      // --- 3. Process Encrypted Content Stream ---     
      // Initialize buffer with data read after the header, if any
      let currentBuffer = firstChunkData ? firstChunkData : new Uint8Array(0); 
      firstChunkData = undefined; // Clear the temporary variable
      let processedEncryptedBytes = 0;
      let readComplete = false; // Tracks if the *input* stream has ended
      let expectedChunkIndex = BigInt(0);
      let processedOriginalBytes = BigInt(0);
      // --- REVISED DECRYPTION QUEUE LOGIC ---
      let decryptionOrder = 0; // Tracks the *next expected write order*, initialized to 0
      const decryptionQueue: { order: number; decryptedChunkData: Uint8Array }[] = [];
      let writingInProgress = false;
      let allDecryptionTasksSubmitted = false; // Flag when all chunks sent to workers
      let decryptionError: Error | null = null; // To capture errors
      let activeDecryptionTaskCount = 0; // Counter for active decryption tasks

      // Function to write decrypted chunks in order
      const writeDecryptedQueuedChunks = async () => {
          if (writingInProgress) return;
          writingInProgress = true;
          try {
              decryptionQueue.sort((a, b) => a.order - b.order); // Keep sorted
              while (decryptionQueue.length > 0 && decryptionQueue[0].order === decryptionOrder) {
                  const item = decryptionQueue.shift();
                  if (item && writer) {
                      try {
                          // Update HMAC *before* writing
                          this.hmacStreamService.hmacStreamUpdate(hmacState, item.decryptedChunkData);
                          // Write to output stream
                          await writer.write(item.decryptedChunkData);
                          decryptionOrder++; // Increment expected order
                          // Update progress based on original bytes written
                          processedOriginalBytes += BigInt(item.decryptedChunkData.length);
                          this.updateProgress(Number(processedOriginalBytes), originalSize, onProgress);
                          // Release buffer? No, the buffer came from worker, should be managed there or GC'd
                      } catch (writeError) {
                          if (writer && !aborted) { await writer.abort(writeError); aborted = true; }
                          throw new HomoEncError(HomoEncErrorCode.STREAM_WRITE_ERROR, ErrorLevel.CRITICAL, "写入解密块失败 (loop)", writeError instanceof Error ? writeError : undefined);
                      }
                  } else if (!writer) {
                      // If writer is null, we likely aborted, stop processing
                      break;
                  } else {
                      // Item not ready (order mismatch) or queue empty
                      // Or item was null?
                      break;
                  }
              }
          } catch (error) {
              decryptionError = error instanceof Error ? error : new Error(String(error));
              // Abort should happen within the catch block where error occurred
          } finally {
              writingInProgress = false;
          }
      };
      // --- END REVISED DECRYPTION QUEUE LOGIC ---

      const decryptionPromises: Promise<void>[] = [];
      let tailBuffer = new Uint8Array(0); // Buffer for the final HMAC bytes
      
      // --- 流控参数 ---
      const MAX_CURRENT_BUFFER_SIZE = 50 * 1024 * 1024; // 例如 50MB
      const MAX_ACTIVE_DECRYPTION_TASKS = (CONSTANTS_V3.WORKER_POOL_SIZE || 4) * 5; // 例如 Worker池大小的5倍
      const PAUSE_DELAY_MS = 50; // 暂停时的延迟 (原为100)
      const DECRYPTION_QUEUE_THRESHOLD = MAX_ACTIVE_DECRYPTION_TASKS * 2; // 新增阈值
      // --- 流控参数结束 ---
      
      processingLoop: while (true) { // Loop indefinitely until broken out of
        // --- NEW: Proactive Pause if Decryption Queue is too large ---
        if (decryptionQueue.length > DECRYPTION_QUEUE_THRESHOLD) {
          // Attempt to clear some of the backlog
          if (decryptionQueue.length > 0 && !writingInProgress) {
            await writeDecryptedQueuedChunks();
          }
          // Wait before re-evaluating
          await new Promise(resolve => setTimeout(resolve, PAUSE_DELAY_MS)); 
          continue processingLoop; // Re-evaluate all conditions from the top
        }
        // --- END NEW ---

        // --- 流控检查 ---
        let paused = false;
        while (
          currentBuffer.length > MAX_CURRENT_BUFFER_SIZE ||
          activeDecryptionTaskCount >= MAX_ACTIVE_DECRYPTION_TASKS
        ) {
          if (!paused) {
            paused = true;
          }
          // 在暂停期间，持续尝试处理已解密的块的写入，直到队列为空或写入操作正在进行
          while (decryptionQueue.length > 0 && !writingInProgress) { // MODIFIED: inner loop
            await writeDecryptedQueuedChunks();
            // 如果写入后队列仍然有东西，并且没有其他写入操作在进行，则短暂等待一下再次尝试
            // 避免在 writeDecryptedQueuedChunks 内部逻辑未及时更新 writingInProgress 时造成死循环
            if (decryptionQueue.length > 0 && !writingInProgress) {
                await new Promise(resolve => setTimeout(resolve, 10)); // Short delay for next attempt
            }
          }
          // 如果队列清空了或者写入正在进行了，再执行标准的 PAUSE_DELAY_MS
          await new Promise(resolve => setTimeout(resolve, PAUSE_DELAY_MS));
          // 检查是否有解密任务已完成，从未完成列表中移除
          // 注意：decryptionPromises 中的 promise 在完成后不会自动从中移除，
          // 这里的 .length 主要用于限制新任务的派发。
          // 更准确的"正在进行中"的计数可能需要更复杂的管理。
        }
        if (paused) {
        }
        // --- 流控检查结束 ---

        let chunkParsed = false;
        // --- Try parsing first ---        
        if (processedEncryptedBytes < encryptedContentLength && currentBuffer.length > 0) {
            try {
              if (fileHeader.formatVersion === 1) {
                  // --- V1 Parsing Logic ---
                  const v1NonceSize = CONSTANTS.NONCE_SIZE;
                  const v1TagSize = CONSTANTS.TAG_SIZE;
                  const v1ChunkSize = BigInt(CONSTANTS.CHUNK_SIZE);
                  
                  const remainingOriginalSize = BigInt(originalSize) - processedOriginalBytes; // Track original bytes for V1 chunk size
                  if (remainingOriginalSize <= BigInt(0)) {
                      // Should not happen if processedEncryptedBytes < encryptedContentLength check is working
                      break processingLoop;
                  }
                  const originalChunkSizeNum = Number(remainingOriginalSize);
                  const ciphertextLength = originalChunkSizeNum + v1TagSize;
                  const requiredLength = v1NonceSize + ciphertextLength;

                  // Check if we have enough data *and* this chunk fits within encryptedContentLength
                  if (currentBuffer.length >= requiredLength) {
                      const bytesNeededForChunk = requiredLength;
                      if (processedEncryptedBytes + bytesNeededForChunk <= encryptedContentLength) {
                          const nonce = currentBuffer.slice(0, v1NonceSize);
                          const ciphertext = currentBuffer.slice(v1NonceSize, requiredLength);
                          const chunk: EncryptedChunk = {
                              chunkIndex: expectedChunkIndex,
                              originalOffset: processedOriginalBytes, // Use tracked original bytes
                              nonce,
                              ciphertext
                          };
                          activeDecryptionTaskCount++; // INCREMENT COUNTER

                          const taskPromise = this.workerManager.decryptChunk(chunk, dekForHmac)
                                  .then(decryptedChunk => {
                                      const order = Number(decryptedChunk.chunkIndex);
                                      decryptionQueue.push({ order: order, decryptedChunkData: decryptedChunk.data });
                                      writeDecryptedQueuedChunks(); 
                                  })
                                  .catch(err => {
                                      if (writer && !aborted) { writer.abort(err); aborted = true; }
                                      if (!decryptionError) decryptionError = err instanceof Error ? err : new Error(String(err));
                                      throw err; 
                                  }) 
                                  .finally(() => {
                                    activeDecryptionTaskCount--; // DECREMENT COUNTER
                                  });
                          decryptionPromises.push(taskPromise);
                          currentBuffer = currentBuffer.slice(requiredLength);
                          processedEncryptedBytes += requiredLength;
                          expectedChunkIndex++;
                          // processedOriginalBytes updated in writeDecryptedQueuedChunks
                          chunkParsed = true;
                      } else {
                          // Not enough remaining capacity for this chunk, need more data or boundary crossed
                          chunkParsed = false;
                      }
                  } else {
                       // Not enough data in buffer for V1 chunk
                       chunkParsed = false;
                  }
              } else if (fileHeader.formatVersion === CONSTANTS_V3.FORMAT_VERSION) {
                  // --- V3 Parsing Logic ---
                  try {
                      if (currentBuffer.length >= CONSTANTS_V3.CHUNK_METADATA_SIZE) {
                          const view = new DataView(currentBuffer.buffer, currentBuffer.byteOffset, currentBuffer.byteLength);
                          const tempCiphertextLength = view.getUint32(16, true);
                          const tempTotalSize = CONSTANTS_V3.CHUNK_METADATA_SIZE + CONSTANTS_V3.NONCE_SIZE + tempCiphertextLength;
                          
                          // Check if we have enough data *and* this chunk fits within encryptedContentLength
                          if (currentBuffer.length >= tempTotalSize) {
                              if (processedEncryptedBytes + tempTotalSize <= encryptedContentLength) {
                                  const { chunk, parsedSize } = HomoEncFile.deserializeEncryptedChunk(currentBuffer.slice(0, tempTotalSize));
                                  if (chunk.chunkIndex !== expectedChunkIndex) {
                                      throw new HomoEncError(HomoEncErrorCode.INVALID_CHUNK_INDEX, ErrorLevel.CRITICAL, `块索引不匹配: 期望 ${expectedChunkIndex}, 得到 ${chunk.chunkIndex}`);
                                  }
                                  activeDecryptionTaskCount++; // INCREMENT COUNTER
                                  
                                  const taskPromise = this.workerManager.decryptChunk(chunk, dekForHmac)
                                          .then(decryptedChunk => {
                                              const order = Number(decryptedChunk.chunkIndex);
                                              decryptionQueue.push({ order: order, decryptedChunkData: decryptedChunk.data });
                                              writeDecryptedQueuedChunks(); 
                                          })
                                          .catch(err => {
                                              if (writer && !aborted) { writer.abort(err); aborted = true; }
                                              if (!decryptionError) decryptionError = err instanceof Error ? err : new Error(String(err));
                                              throw err; 
                                          })
                                          .finally(() => {
                                            activeDecryptionTaskCount--; // DECREMENT COUNTER
                                          });
                                  decryptionPromises.push(taskPromise);
                                  currentBuffer = currentBuffer.slice(parsedSize);
                                  processedEncryptedBytes += parsedSize;
                                  expectedChunkIndex++;
                                  // processedOriginalBytes updated in writeDecryptedQueuedChunks
                                  chunkParsed = true;
                              } else {
                                  // Not enough remaining capacity for this chunk, need more data or boundary crossed
                                  chunkParsed = false;
                              }
                          } else {
                              // Not enough data in buffer for V2 chunk
                              chunkParsed = false;
                          }
                      } else {
                          // Not enough data for metadata
                          chunkParsed = false;
                      }
                  } catch (deserializeError) {
                     if (deserializeError instanceof HomoEncError && deserializeError.code === HomoEncErrorCode.INVALID_FILE_FORMAT && deserializeError.message.includes('数据长度不足')) {
                       chunkParsed = false;
                     } else {
                       throw deserializeError;
                     }
                  }
              } else {
                  throw new HomoEncError(HomoEncErrorCode.INVALID_FILE_VERSION, ErrorLevel.CRITICAL, `不支持的文件版本: ${fileHeader.formatVersion}`);
              }
            } catch (parseError) {
                if (writer && !aborted) { await writer.abort(parseError); aborted = true; }
                throw parseError;
            }
        } // End if (can process buffer)

        // --- Read more data if needed OR if we finished content and need HMAC ---        
        if (!chunkParsed || processedEncryptedBytes >= encryptedContentLength) {
            if (readComplete) { 
                // Stream already ended. If we couldn't parse remaining buffer, it's an error.
                if (currentBuffer.length > 0 && processedEncryptedBytes < encryptedContentLength) {
                    throw new HomoEncError(HomoEncErrorCode.INVALID_FILE_FORMAT, ErrorLevel.CRITICAL, "文件意外结束，加密内容不完整");
                } else {
                    // Stream ended, and either buffer is empty or we finished encrypted content.
                    // Break the loop, HMAC reading will happen next.
                    break processingLoop;
                }
            }
            
            // Read next chunk from stream
            if (!reader) throw new Error("Reader is unexpectedly null");
            const { value, done } = await reader.read();
            readComplete = done ?? false;

            if (!done && value) {
                // Received new data chunk (value)
                let dataForBuffer: Uint8Array; // Data intended for currentBuffer (parsing encrypted chunks)
                let dataForTail: Uint8Array; // Data intended for tailBuffer (HMAC)

                const remainingEncryptedCapacity = encryptedContentLength - processedEncryptedBytes;
                
                // --- Added Debug Log ---
                // --- End Debug Log ---

                if (remainingEncryptedCapacity > 0) {
                    // Still expecting encrypted data
                    if (value.length <= remainingEncryptedCapacity) {
                        // This chunk fits entirely within remaining encrypted content
                        dataForBuffer = value;
                        dataForTail = new Uint8Array(0);
                    } else {
                        // This chunk crosses the boundary
                        dataForBuffer = value.slice(0, remainingEncryptedCapacity);
                        dataForTail = value.slice(remainingEncryptedCapacity);
                    }
                } else {
                    // All encrypted content already processed, this entire chunk is tail data
                    dataForBuffer = new Uint8Array(0);
                    dataForTail = value;
                }

                // Append to currentBuffer if needed
                if (dataForBuffer.length > 0) {
                    const newBuffer = new Uint8Array(currentBuffer.length + dataForBuffer.length);
                    newBuffer.set(currentBuffer, 0);
                    newBuffer.set(dataForBuffer, currentBuffer.length);
                    currentBuffer = newBuffer;
                }

                // Append to tailBuffer if needed
                if (dataForTail.length > 0) {
                    const newTail = new Uint8Array(tailBuffer.length + dataForTail.length);
                    newTail.set(tailBuffer, 0);
                    newTail.set(dataForTail, tailBuffer.length);
                    tailBuffer = newTail;
                }

            } else if (done) {
                 // If stream ended unexpectedly early before processing all encrypted bytes
                 if (processedEncryptedBytes < encryptedContentLength) {
                      throw new HomoEncError(HomoEncErrorCode.INVALID_FILE_FORMAT, ErrorLevel.CRITICAL, "文件意外结束，加密内容不完整");
                 }
                 // Normal end after reading all content and potential HMAC parts
                 break processingLoop; 
            }
        } // End if need to read
        // Else (chunkParsed is true and haven't reached end of encrypted content): loop continues to process currentBuffer

      } // End while processingLoop

      
      // --- FIX: Move any remaining data from currentBuffer (likely HMAC start) to tailBuffer ---
      if (currentBuffer.length > 0) {
          const newTail = new Uint8Array(tailBuffer.length + currentBuffer.length);
          newTail.set(tailBuffer, 0);
          newTail.set(currentBuffer, tailBuffer.length);
          tailBuffer = newTail;
          currentBuffer = new Uint8Array(0); // Clear currentBuffer
      }
      // --- End FIX ---

      // --- 4. Wait for pending operations ---
      await Promise.all(decryptionPromises);
      // --- FIX: Signal that all tasks are submitted, so the final write check knows ---      
      allDecryptionTasksSubmitted = true; 

      // Ensure all writes are finished using a more robust loop
      let waitLoopCount = 0;
      const maxWaitLoops = 12000; // ~10 minutes timeout (12000 * 50ms)
      while ((decryptionQueue.length > 0 || writingInProgress) && waitLoopCount < maxWaitLoops) {
          if (decryptionError) {
              throw decryptionError; // Propagate error from write loop
          }
          // Try writing again in case the correct chunk arrived while waiting
          await writeDecryptedQueuedChunks(); 
          if (decryptionQueue.length > 0 || writingInProgress) {
              await new Promise(resolve => setTimeout(resolve, 50));
          }
          waitLoopCount++;
      }
      
      if (waitLoopCount >= maxWaitLoops) {
          if(writer && !aborted) await writer.abort(new Error("Decryption write queue timeout"));
          throw new HomoEncError(HomoEncErrorCode.OPERATION_TIMEOUT, ErrorLevel.CRITICAL, "解密写入队列超时");
      }
      if (decryptionError) {
          throw decryptionError; // Throw error if write loop failed
      }


      // --- 5. Verify HMAC ---     
      if (!hmacState) throw new Error("HMAC state is unexpectedly null before finalization.");
      const calculatedHmac = this.hmacStreamService.hmacStreamFinal(hmacState);
      hmacState = null;

      // Read appended HMAC from the stream end

      // --- REVISED HMAC Reading Logic ---
      // If the main loop finished because the stream ended (readComplete=true),
      // but we still don't have enough data in the tail buffer, then it's an error.
      if (readComplete && tailBuffer.length < CONSTANTS_V3.HMAC_SIZE) {
           throw new HomoEncError(HomoEncErrorCode.INVALID_FILE_FORMAT, ErrorLevel.CRITICAL, "文件末尾缺少完整的 HMAC 数据");
      }

      // If not readComplete yet, try reading more until buffer is full or stream ends
      while(tailBuffer.length < CONSTANTS_V3.HMAC_SIZE && !readComplete) {
          if(reader){ // Check reader exists
              const { value, done } = await reader.read();
              readComplete = done ?? false; // Update readComplete here
              if (done) {
                  // Break the loop, the check below will handle insufficient length
                  break;
              }
              if (value) { // Check value exists
                 const newTail = new Uint8Array(tailBuffer.length + value.length);
                 newTail.set(tailBuffer);
                 newTail.set(value, tailBuffer.length);
                 // Don't trim here, let the final slice handle it
                 tailBuffer = newTail;
              }
          } else {
              console.error('[ERROR] 读取校验数据中断');
               throw new HomoEncError(HomoEncErrorCode.INTERNAL_ERROR, ErrorLevel.CRITICAL, "Reader is null during HMAC read attempt");
          }
      }

      // Final check after the loop
      if (tailBuffer.length < CONSTANTS_V3.HMAC_SIZE) {
          throw new HomoEncError(HomoEncErrorCode.INVALID_FILE_FORMAT, ErrorLevel.CRITICAL, "无法读取文件末尾的 HMAC (最终检查)");
      }

      // Ensure we only use the exact HMAC size from the tail buffer
      const appendedHmac = tailBuffer.slice(0, CONSTANTS_V3.HMAC_SIZE);

      const hmacValid = await this.core.constantTimeEqual(calculatedHmac, appendedHmac);
      if (!hmacValid) {
          if (writer && !aborted) { await writer.abort(new Error("HMAC validation failed")); aborted = true; }
          throw new HomoEncError(HomoEncErrorCode.HMAC_VALIDATION_FAILED, ErrorLevel.CRITICAL, "文件完整性校验失败 (HMAC不匹配)");
      }

      // --- 6. Close StreamSaver ---     
      if (writer && !aborted) {
          await writer.close();
          writer = null;
      } else {
      }
      
      // Final progress update
      this.updateProgress(originalSize, originalSize, onProgress);

    } catch (error) { // Ensure this catch is correctly placed
        if (writer && !aborted) {
            await writer.abort(error instanceof Error ? error : new Error(String(error))).catch(abortErr => console.error('[ERROR] 写入器中止失败:', abortErr));
            aborted = true; 
        }
        // Rethrow standard error
        if (!(error instanceof HomoEncError)) {
            throw new HomoEncError(HomoEncErrorCode.FILE_DECRYPTION_FAILED, ErrorLevel.CRITICAL, "文件解密失败 (流式)", error instanceof Error ? error : undefined);
        } else {
            throw error;
        }
    } finally {
        if (reader) {
            // Ensure the reader is released if the stream wasn't fully consumed or errored early
            reader.cancel().catch(cancelErr => console.warn('[WARN] 取消读取失败:', cancelErr));
            reader.releaseLock();
        }
        if (dekForHmac) {
            this.core.secureZero(dekForHmac);
        }
        // Ensure worker manager is terminated if appropriate (outside this function?)
    }
  }

  /**
   * 验证加密/解密输入
   * @param file 文件
   * @param homoKey 同态密钥
   */
  private validateInput(file: File, homoKey: string): void {
    if (!file) {
      throw new HomoEncError(HomoEncErrorCode.INVALID_INPUT, ErrorLevel.WARNING, '未提供文件');
    }
    if (file.size === 0) {
      throw new HomoEncError(HomoEncErrorCode.INVALID_FILE_SIZE, ErrorLevel.WARNING, '文件不能为空');
    }
    if (!homoKey) {
      throw new HomoEncError(HomoEncErrorCode.INVALID_HOMO_KEY, ErrorLevel.WARNING, '未提供HomoKey');
    }
  }

  /**
   * 序列化加密块（公开静态：SDK/运行时管道的 wire 编解码入口）
   * @param chunk 加密块
   * @returns 序列化后的加密块数据
   */
  public static serializeEncryptedChunk(chunk: EncryptedChunk): Uint8Array {
    return serializeChunk(chunk);
  }

  /**
   * 反序列化加密块（公开静态：SDK/运行时管道的 wire 编解码入口）
   * @param data 序列化的加密块数据
   * @returns 解析出的加密块及其在输入数据中占用的总字节数
   * @throws 如果数据长度不足，抛出 HomoEncError
   */
  public static deserializeEncryptedChunk(data: Uint8Array): { chunk: EncryptedChunk; parsedSize: number } {
    return deserializeChunk(data);
  }

  /**
   * 更新进度
   * @param processedBytes 已处理的字节数
   * @param totalBytes 总字节数
   * @param onProgress 进度回调函数
   */
  private updateProgress(
    processedBytes: number,
    totalBytes: number,
    onProgress?: (progress: EncryptionProgress) => void
  ): void {
    if (!onProgress) return;
    const now = Date.now();
    if (now - this.lastProgressUpdate < CONSTANTS_V3.PROGRESS_UPDATE_INTERVAL && processedBytes < totalBytes) {
      return;
    }
    this.lastProgressUpdate = now;
    const percentage = totalBytes > 0 ? Math.min(100, (processedBytes / totalBytes) * 100) : 0;
    onProgress({ processedBytes, totalBytes, percentage: Math.floor(percentage), timestamp: now });
  }

  /**
   * 释放资源
   */
  public dispose(): void {
    this.workerManager.terminate();
    this.blobRegistry.dispose();
  }
} 