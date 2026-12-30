import type { JSX } from '@opentui/solid';
import { createElement, insert, setProp } from '@opentui/solid';
import { createSignal } from 'solid-js';
import {
  type QueueMirrorReadResult,
  readQueueMirrorSnapshot,
} from './queue-mirror';

type QueueTheme = {
  readonly accent: unknown;
  readonly text: unknown;
  readonly textMuted: unknown;
};

type V2QueueControllerOptions = {
  readonly getDirectory: () => string;
  readonly getSessionID: () => string | undefined;
  readonly read?: (directory: string) => Promise<QueueMirrorReadResult>;
  readonly requestRender: () => void;
  readonly theme: () => QueueTheme;
};

interface V2QueueCommand {
  readonly title: string;
  readonly slash: { readonly name: string };
  run(): Promise<void>;
}

export interface V2QueueController {
  readonly command: V2QueueCommand;
  render(): JSX.Element;
  refresh(): Promise<void>;
  dispose(): void;
}

type Child = JSX.Element | string | number | null | undefined | false;

export function createV2QueueController(
  options: V2QueueControllerOptions,
): V2QueueController {
  const read = options.read ?? readQueueMirrorSnapshot;
  const [result, setResult] = createSignal<QueueMirrorReadResult>({
    kind: 'unavailable',
    reason: 'missing',
  });
  const [visible, setVisible] = createSignal(false);
  let openScope: { directory: string; sessionID: string } | undefined;
  let requestVersion = 0;
  const isCurrent = (scope: {
    directory: string;
    sessionID: string;
  }): boolean =>
    options.getDirectory() === scope.directory &&
    options.getSessionID() === scope.sessionID;
  let disposed = false;

  const hide = (requestRender: boolean): void => {
    if (!visible()) return;
    openScope = undefined;
    requestVersion += 1;
    setVisible(false);
    if (requestRender) options.requestRender();
  };

  const run = async (): Promise<void> => {
    if (disposed) return;
    if (visible()) {
      hide(true);
      return;
    }
    const sessionID = options.getSessionID();
    if (sessionID === undefined) return;
    const scope = { sessionID, directory: options.getDirectory() };
    const version = ++requestVersion;
    const nextResult = await read(scope.directory);
    if (disposed || requestVersion !== version || !isCurrent(scope)) return;
    openScope = scope;
    setResult(nextResult);
    setVisible(true);
    options.requestRender();
  };

  const refresh = async (): Promise<void> => {
    const scope = openScope;
    if (disposed || !visible() || scope === undefined) return;
    if (!isCurrent(scope)) {
      hide(true);
      return;
    }
    const version = ++requestVersion;
    const nextResult = await read(scope.directory);
    if (disposed || openScope !== scope || requestVersion !== version) return;
    if (!isCurrent(scope)) {
      hide(true);
      return;
    }
    setResult(nextResult);
    options.requestRender();
  };

  return {
    command: {
      title: 'OMO: background queue',
      slash: { name: 'queue' },
      run,
    },
    render: () => {
      const root = box({ width: '100%', flexDirection: 'column' });
      insert(root, () =>
        // The slot can redraw on navigation before the next file refresh.
        visible() && openScope !== undefined && isCurrent(openScope)
          ? renderQueueSidebar(result(), openScope.sessionID, options.theme())
          : box({ width: '100%', height: 0 }),
      );
      return root;
    },
    refresh,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      hide(false);
    },
  };
}

function renderQueueSidebar(
  result: QueueMirrorReadResult,
  parentSessionID: string,
  theme: QueueTheme,
): JSX.Element {
  const children: Child[] = [text({ fg: theme.text }, ['Background queue'])];
  switch (result.kind) {
    case 'unavailable':
      children.push(
        text({ fg: theme.textMuted }, [`Queue unavailable (${result.reason})`]),
      );
      break;
    case 'available': {
      const parent = result.snapshot.parents.find(
        (candidate) => candidate.parentSessionID === parentSessionID,
      );
      children.push(
        text({ fg: theme.textMuted }, [
          `Queued ${parent?.totalQueued ?? 0}  Postponed ${parent?.postponedCount ?? 0}${parent?.paused ? '  Paused' : ''}`,
        ]),
      );
      for (const admission of parent?.admissions ?? []) {
        const position =
          admission.state === 'postponed'
            ? 'postponed'
            : admission.queuePosition === undefined
              ? 'queued'
              : `#${admission.queuePosition}`;
        children.push(
          box({ width: '100%', flexDirection: 'row' }, [
            text({ fg: theme.accent, width: 12 }, [position]),
            text({ fg: theme.text }, [admission.id]),
          ]),
        );
      }
      if (!parent || parent.admissions.length === 0) {
        children.push(text({ fg: theme.textMuted }, ['Queue is empty']));
      }
      break;
    }
  }
  return box(
    {
      width: '100%',
      flexDirection: 'column',
      border: { type: 'single' },
      paddingLeft: 1,
      paddingRight: 1,
      marginTop: 1,
    },
    children,
  );
}

function element(
  tag: string,
  props: Record<string, unknown>,
  children: readonly Child[] = [],
): JSX.Element {
  const node = createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value !== undefined) setProp(node, key, value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    insert(node, child);
  }
  return node as unknown as JSX.Element;
}

function text(props: Record<string, unknown>, children: readonly Child[]) {
  return element('text', props, children);
}

function box(props: Record<string, unknown>, children: readonly Child[] = []) {
  return element('box', props, children);
}
