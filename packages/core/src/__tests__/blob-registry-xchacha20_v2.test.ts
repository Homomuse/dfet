import { BlobURLRegistry } from '../blob-registry-xchacha20_v2';
import { HomoEncErrorCode } from '../types-xchacha20_v3';

// 准备测试 mock
const mockCreateObjectURL = jest.fn();
const mockRevokeObjectURL = jest.fn();

// 保存原始的 URL 方法
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeAll(() => {
  // 替换 URL 方法
  URL.createObjectURL = mockCreateObjectURL;
  URL.revokeObjectURL = mockRevokeObjectURL;
  
  // 禁用控制台警告，以避免测试输出中的噪音
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterAll(() => {
  // 恢复 URL 方法
  if (originalCreateObjectURL) URL.createObjectURL = originalCreateObjectURL;
  if (originalRevokeObjectURL) URL.revokeObjectURL = originalRevokeObjectURL;
  
  // 恢复控制台
  jest.restoreAllMocks();
});

beforeEach(() => {
  // 重置 mock
  mockCreateObjectURL.mockReset();
  mockRevokeObjectURL.mockReset();
  
  // 清除所有定时器
  jest.useRealTimers();
});

describe('BlobURLRegistry Tests', () => {
  test('创建BlobURLRegistry测试', () => {
    // 使用 fake timers 避免实际的 setInterval 调用
    jest.useFakeTimers();
    
    const registry = new BlobURLRegistry();
    expect(registry).toBeInstanceOf(BlobURLRegistry);
    
    // 清理以避免内存泄漏
    registry.dispose();
  });
  
  test('创建URL测试', () => {
    jest.useFakeTimers();
    
    const registry = new BlobURLRegistry();
    const mockBlob = new Blob(['test']);
    mockCreateObjectURL.mockReturnValue('blob:test-url');
    
    const url = registry.createURL(mockBlob);
    
    expect(url).toBe('blob:test-url');
    expect(mockCreateObjectURL).toHaveBeenCalledWith(mockBlob);
    
    // 检查记录是否正确创建
    expect(registry.hasURL(url)).toBe(true);
    
    registry.dispose();
  });
  
  test('获取记录测试', () => {
    jest.useFakeTimers();
    
    const registry = new BlobURLRegistry();
    const mockBlob = new Blob(['test'], { type: 'text/plain' });
    mockCreateObjectURL.mockReturnValue('blob:test-url');
    
    const url = registry.createURL(mockBlob);
    const record = registry.getRecord(url);
    
    expect(record.url).toBe(url);
    expect(record.type).toBe('text/plain');
    expect(record.size).toBe(4); // 'test'的长度
    expect(record.created).toBeInstanceOf(Date);
    expect(record.lastAccessed).toBeInstanceOf(Date);
    
    registry.dispose();
  });
  
  test('释放URL测试', () => {
    jest.useFakeTimers();
    
    const registry = new BlobURLRegistry();
    const mockBlob = new Blob(['test']);
    mockCreateObjectURL.mockReturnValue('blob:test-url');
    
    const url = registry.createURL(mockBlob);
    registry.revokeURL(url);
    
    expect(mockRevokeObjectURL).toHaveBeenCalledWith(url);
    expect(registry.hasURL(url)).toBe(false);
    
    registry.dispose();
  });
  
  test('清除过期URL测试', () => {
    jest.useFakeTimers();
    
    const registry = new BlobURLRegistry(500); // 500ms过期
    
    mockCreateObjectURL.mockReturnValueOnce('blob:url1');
    mockCreateObjectURL.mockReturnValueOnce('blob:url2');
    
    const url1 = registry.createURL(new Blob(['test1']));
    const url2 = registry.createURL(new Blob(['test2']));
    
    // 模拟时间推进1秒
    jest.advanceTimersByTime(1000);
    
    const clearedCount = registry.cleanExpiredURLs();
    
    expect(clearedCount).toBe(2);
    expect(mockRevokeObjectURL).toHaveBeenCalledTimes(2);
    expect(registry.hasURL(url1)).toBe(false);
    expect(registry.hasURL(url2)).toBe(false);
    
    registry.dispose();
  });
  
  test('获取所有记录测试', () => {
    jest.useFakeTimers();
    
    const registry = new BlobURLRegistry();
    
    mockCreateObjectURL.mockReturnValueOnce('blob:url1');
    mockCreateObjectURL.mockReturnValueOnce('blob:url2');
    
    registry.createURL(new Blob(['test1']));
    registry.createURL(new Blob(['test2']));
    
    const records = registry.getAllRecords();
    
    expect(records.length).toBe(2);
    expect(records.some(r => r.url === 'blob:url1')).toBe(true);
    expect(records.some(r => r.url === 'blob:url2')).toBe(true);
    
    registry.dispose();
  });
  
  test('dispose测试', () => {
    jest.useFakeTimers();
    
    const registry = new BlobURLRegistry();
    
    mockCreateObjectURL.mockReturnValueOnce('blob:url1');
    mockCreateObjectURL.mockReturnValueOnce('blob:url2');
    
    registry.createURL(new Blob(['test1']));
    registry.createURL(new Blob(['test2']));
    
    registry.dispose();
    
    expect(mockRevokeObjectURL).toHaveBeenCalledTimes(2);
    expect(registry.getAllRecords().length).toBe(0);
  });
  
  test('获取统计信息测试', () => {
    jest.useFakeTimers();
    
    const registry = new BlobURLRegistry();
    
    mockCreateObjectURL.mockReturnValueOnce('blob:url1');
    mockCreateObjectURL.mockReturnValueOnce('blob:url2');
    
    registry.createURL(new Blob(['test1'])); // 5字节
    registry.createURL(new Blob(['test2'])); // 5字节
    
    const stats = registry.getStats();
    
    expect(stats.totalURLs).toBe(2);
    expect(stats.totalSizeBytes).toBe(10);
    expect(stats.averageSizeBytes).toBe(5);
    
    registry.dispose();
  });
}); 