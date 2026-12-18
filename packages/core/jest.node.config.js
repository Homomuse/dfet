const base = require('./jest.config');

module.exports = {
  ...base,
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/__tests__/node-sodium.node.ts'],
  setupFilesAfterEnv: [],
  moduleNameMapper: {
    '^\\./libsodium-loader\\.js$': '<rootDir>/src/libsodium-loader-node.js'
  }
};
