/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  testMatch: ['<rootDir>/src/__tests__/**/*.test.ts'],
  testPathIgnorePatterns: [
    '/node_modules/',
    '/v1/'
  ],
  transformIgnorePatterns: [
    '/node_modules/(?!(libsodium-wrappers-sumo|@noble)).+\\.js$'
  ],
  testEnvironment: 'jsdom',
  preset: 'ts-jest',
  transform: {
    '^.+\\.[tj]sx?$': ['ts-jest', { tsconfig: { allowJs: true } }],
  },
  moduleNameMapper: {
    '^streamsaver$': '<rootDir>/src/__tests__/compat/__mocks__/streamsaver.js',
  },
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
};
