# Test scratch directories

Allocate new asynchronous fixtures in the test body. Keep fixture setup,
assertions and resource cleanup inside the callback; await all work that uses
the directory before returning.

```ts
await withTmpDir('import-fixture-', async (directory) => {
  // Arrange, exercise and assert using paths beneath directory.
});
```

The helper creates a unique lease under the checkout's real `.tmp/` directory,
not under the OS temporary directory or process working directory. It rejects a
symlinked scratch root and removes only the allocated lease. A cleanup error
fails a successful test; after a failed test it is reported without replacing
the original failure. An interrupted process may leave a directory behind.

Existing synchronous fixtures and the isolated test preload use the compatibility
helpers in `src/test-utils.ts`. A legacy `createTmpDir` call must be paired with
`removeTmpDir` even if fixture setup or assertions fail. The scratch tripwire
checks test source and designated test support for raw allocations.
