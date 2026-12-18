import { WebStreamWriter } from '../stream-writer';

jest.mock('streamsaver', () => {
  throw new Error('synthetic streamsaver import failure');
});

describe('OPTIONAL streamsaver import failure', () => {
  it('fails closed instead of entering a fallback branch', async () => {
    const writer = new WebStreamWriter('synthetic.txt', 1);
    await expect(writer.write(new Uint8Array([1]))).rejects.toThrow('streamsaver 加载失败');
  });
});
