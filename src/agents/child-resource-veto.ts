import { permissionPatternMatches as matches } from '../utils/skill-policy-validation';
import type { PermissionPolicy } from '../v2/permissions';

/** A later resource exception must still reach native permission evaluation. */
export function deniesWholeAction(
  policy: PermissionPolicy,
  action: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  for (let i = policy.rules.length - 1; i >= 0; i--) {
    const rule = policy.rules[i];
    if (!matches(rule.action, action, platform === 'win32')) continue;
    if (rule.effect !== 'deny') return false;
    if (/^\*+(?: \*)?$/.test(rule.resource)) return true;
  }
  return false;
}

const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\/\/|\\\\)/;
const PAIRED_MACHINE = /^(?!local$)[a-z][a-z0-9-]{1,62}$/;
const MACHINE_PATH = /^(?:\/(?!\/)|~|[A-Za-z]:[\\/]|\\|\*$)/;
const WORKSPACE = /^wrk_[A-Za-z0-9_-]+$/;

function resourceCasing(
  action: string,
  resource: string,
  platform: NodeJS.Platform,
  workspace: boolean,
): 'exact' | 'folded' | 'unknown' {
  if (action !== 'read' && action !== 'edit' && action !== 'external_directory')
    return platform === 'win32' ? 'folded' : 'exact';
  if (WINDOWS_PATH.test(resource)) return 'folded';
  const colon = resource.indexOf(':');
  if (colon > 1) {
    const prefix = resource.slice(0, colon);
    const path = resource.slice(colon + 1);
    const machine = PAIRED_MACHINE.test(prefix);
    const sandbox = WORKSPACE.test(prefix);
    if ((prefix === 'local' || machine || sandbox) && WINDOWS_PATH.test(path))
      return 'folded';
    if (sandbox) return 'exact';
    if (machine && MACHINE_PATH.test(path)) return 'unknown';
  }
  return !workspace && (platform === 'darwin' || platform === 'win32')
    ? 'folded'
    : 'exact';
}

/** Apply supplemental denials only: allow and ask stay with native policy. */
export function deniesChildResource(
  policy: PermissionPolicy,
  action: string,
  resource: string,
  { platform = process.platform, workspace = false } = {},
): boolean {
  const casing = resourceCasing(action, resource, platform, workspace);
  const denies = (ignoreResourceCase: boolean) =>
    policy.rules.findLast(
      (rule) =>
        matches(rule.action, action, platform === 'win32') &&
        matches(rule.resource, resource, ignoreResourceCase),
    )?.effect === 'deny';
  return (
    (casing !== 'folded' && denies(false)) ||
    (casing !== 'exact' && denies(true))
  );
}
