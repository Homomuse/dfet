/**
 * streamsaver 手动 mock（jest moduleNameMapper: '^streamsaver$'）
 *
 * OPTIONAL browser-file 的 StreamSaver 依赖 ServiceWorker/MITM 页面，jsdom 下无法真实工作。
 * compat 套件不覆盖文件级流式下载，仅需模块可加载；真实资产部署由独立验收覆盖。
 */
module.exports = {
  __esModule: true,
  default: {
    createWriteStream: () => ({
      getWriter: () => ({
        write: async () => {},
        close: async () => {},
        abort: async () => {},
      }),
    }),
    mitm: '',
    supported: false,
  },
};
