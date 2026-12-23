import { isRecord } from '../utils/guards';
import { parseModelReference } from '../utils/session';
import type { ModelRef } from './types';

export type ChainEntry = { id: string; variant?: string };

export const sameEntry = (a?: ChainEntry, b?: ChainEntry) =>
  a?.id === b?.id && (a?.variant ?? 'default') === (b?.variant ?? 'default');

export const fromNativeModel = ({
  providerID,
  id,
  variant,
}: ModelRef): ChainEntry => ({ id: `${providerID}/${id}`, variant });

export function readNativeModel(
  model: unknown,
  allowNullVariant = false,
): ChainEntry | undefined {
  if (!isRecord(model) || typeof model.providerID !== 'string') return;
  // Native id selects the configured alias; modelID-only transports are legacy.
  const id = model.id ?? model.modelID;
  if (typeof id !== 'string') return;
  const { providerID, variant } = model;
  if (
    variant !== undefined &&
    typeof variant !== 'string' &&
    !(allowNullVariant && variant === null)
  )
    return;
  return fromNativeModel({
    id,
    providerID,
    variant: typeof variant === 'string' ? variant : undefined,
  });
}

export function toNativeModel({
  id,
  variant,
}: ChainEntry): ModelRef | undefined {
  const ref = parseModelReference(id);
  if (!ref?.providerID) return;
  const selectedVariant = variant ?? ref.variant;
  return {
    providerID: ref.providerID,
    id: ref.modelID,
    ...(selectedVariant !== undefined ? { variant: selectedVariant } : {}),
  };
}
