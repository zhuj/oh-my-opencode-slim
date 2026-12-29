import { type TestOptions, test } from 'bun:test';
import { withTmpDir } from './test-utils';

type RowArgs<Row> = Row extends readonly unknown[] ? Row : [Row];

/** The scratch lease encloses setup, the test body, and awaited teardown. */
export function scratchFixtureTest(
  prefix: string,
  setup: (root: string) => void | Promise<void>,
  teardown: () => void | Promise<void>,
) {
  const scoped =
    <Args extends readonly unknown[]>(body: (...args: Args) => unknown) =>
    (...args: Args) =>
      withTmpDir(prefix, async (root) => {
        let failure: { error: unknown } | undefined;
        try {
          await setup(root);
          await body(...args);
        } catch (error) {
          failure = { error };
        }
        try {
          await teardown();
        } catch (error) {
          if (!failure) throw error;
          console.error('Test fixture teardown failed:', error);
        }
        if (failure) throw failure.error;
      });

  return Object.assign(
    (name: string, body: () => unknown, options?: number | TestOptions) =>
      test(name, scoped(body), options),
    {
      each:
        <Row>(rows: readonly Row[]) =>
        (
          name: string,
          body: (...args: RowArgs<Row>) => unknown,
          options?: number | TestOptions,
        ) =>
          test.each(rows)(
            name,
            (...args: unknown[]) => scoped(body)(...(args as RowArgs<Row>)),
            options,
          ),
    },
  );
}
